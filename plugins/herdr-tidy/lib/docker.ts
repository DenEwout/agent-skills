// Docker side of the stacks: the compose projects with their containers, start time and memory, and the two
// commands that change them. Byte-identical in herdr-plugins/stacks/docker.ts and plugins/herdr-tidy/lib/docker.ts.
//
// Reads go to the Engine API on the unix socket, not the docker CLI: on the VPS `docker compose ls` takes
// 0.8-1.6s (most of it CLI start-up), `GET /containers/json` about 0.4s. Memory comes from cgroup v2 files
// (instant) and falls back to the one-shot stats endpoint. Writes use `docker compose -p <project>`, which
// works by project name from any folder, without the compose files.
//
// Environment: DOCKER_HOST (unix:// only), STACKS_DOCKER_SOCKET, STACKS_DOCKER_BIN, STACKS_CGROUP_ROOT (tests).
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { type DockerCache, type Env, FORMAT_VERSION, type Project, readDockerCache, statePaths, writeJson } from "./format.ts";

export interface Container {
  id: string; project: string; service: string; state: string; working_dir?: string; config_files: string[];
  started_at?: string; memory?: number;
}

export function socketOf(env: Env = process.env): string {
  if (env.STACKS_DOCKER_SOCKET) return env.STACKS_DOCKER_SOCKET;
  if (env.DOCKER_HOST?.startsWith("unix://")) return env.DOCKER_HOST.slice("unix://".length);
  return "/var/run/docker.sock";
}

export function api(path: string, env: Env = process.env, timeoutMs = 8000): Promise<any> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: socketOf(env), path, method: "GET", headers: { host: "docker" } }, (res) => {
      let buf = "";
      res.setEncoding("utf8");
      res.on("data", (d) => (buf += d));
      res.on("end", () => {
        if ((res.statusCode ?? 500) >= 400) return reject(new Error(`docker ${path}: ${res.statusCode} ${buf.trim().slice(0, 200)}`));
        try { resolve(JSON.parse(buf)); } catch (e) { reject(e); }
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`docker ${path}: timed out`)));
    req.on("error", (e: NodeJS.ErrnoException) =>
      reject(e.code === "ENOENT" || e.code === "ECONNREFUSED" ? new Error(`docker isn't reachable at ${socketOf(env)}`) : e));
    req.end();
  });
}

const ZERO_TIME = /^0001-01-01/;

/** Memory as `docker stats` counts it: usage minus inactive file cache. undefined: no cgroup file. */
export function cgroupMemory(id: string, env: Env = process.env): number | undefined {
  const dir = join(env.STACKS_CGROUP_ROOT || "/sys/fs/cgroup/system.slice", `docker-${id}.scope`);
  try {
    const current = Number(readFileSync(join(dir, "memory.current"), "utf8").trim());
    let inactive = 0;
    try { inactive = Number(readFileSync(join(dir, "memory.stat"), "utf8").match(/^inactive_file (\d+)$/m)?.[1] ?? 0); } catch { /* no stat */ }
    return Number.isFinite(current) ? Math.max(0, current - inactive) : undefined;
  } catch { return undefined; }
}

async function statsMemory(id: string, env: Env): Promise<number | undefined> {
  try {
    const s = await api(`/containers/${id}/stats?stream=false&one-shot=true`, env, 2000);
    const usage = s?.memory_stats?.usage;
    if (typeof usage !== "number") return undefined;
    return Math.max(0, usage - (s.memory_stats.stats?.inactive_file ?? 0));
  } catch { return undefined; }
}

/** All containers that belong to a compose project, with start time and memory for the running ones. */
export async function listContainers(env: Env = process.env): Promise<Container[]> {
  const filters = encodeURIComponent(JSON.stringify({ label: ["com.docker.compose.project"] }));
  const list: any[] = await api(`/containers/json?all=1&filters=${filters}`, env);
  return Promise.all(list.map(async (c) => {
    const l = c.Labels ?? {};
    const out: Container = {
      id: c.Id, project: l["com.docker.compose.project"], service: l["com.docker.compose.service"] ?? "", state: c.State ?? "",
      working_dir: l["com.docker.compose.project.working_dir"] || undefined,
      config_files: (l["com.docker.compose.project.config_files"] ?? "").split(",").filter(Boolean),
    };
    if (out.state === "running") {
      try {
        const started = (await api(`/containers/${c.Id}/json`, env))?.State?.StartedAt;
        if (started && !ZERO_TIME.test(started)) out.started_at = started;
      } catch { /* gone meanwhile */ }
      out.memory = cgroupMemory(c.Id, env) ?? await statsMemory(c.Id, env);
    }
    return out;
  }));
}

/** Containers grouped per project, sorted by name. */
export function projectsOf(containers: Container[]): Project[] {
  const by = new Map<string, Container[]>();
  for (const c of containers) by.set(c.project, [...(by.get(c.project) ?? []), c]);
  return [...by.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([name, cs]) => {
    const running = cs.filter((c) => c.state === "running");
    const starts = running.map((c) => c.started_at).filter((s): s is string => !!s).sort((a, b) => Date.parse(a) - Date.parse(b));
    return {
      name, running: running.length, total: cs.length,
      working_dir: cs.find((c) => c.working_dir)?.working_dir,
      config_files: cs.find((c) => c.config_files.length)?.config_files ?? [],
      started_at: starts[0],
      memory: running.reduce((n, c) => n + (c.memory ?? 0), 0),
    };
  });
}

export const listProjects = async (env: Env = process.env) => projectsOf(await listContainers(env));

/**
 * Reads docker and writes the cache (format.ts, docker cache). On failure the last good project list stays,
 * with the error next to it. Returns what it wrote.
 */
export async function refreshCache(env: Env = process.env): Promise<DockerCache> {
  const paths = statePaths(env);
  let cache: DockerCache;
  const ts = new Date().toISOString(); // the figures are as old as the moment we asked
  try {
    cache = { v: FORMAT_VERSION, ts, projects: await listProjects(env) };
  } catch (e) {
    const prev = readDockerCache(paths.docker);
    cache = { v: FORMAT_VERSION, ts, projects: prev?.projects ?? [], error: (e as Error).message };
  }
  writeJson(paths.docker, cache);
  return cache;
}

/** `docker compose -p <project> stop|down`. down never removes volumes (no -v). */
export function compose(project: string, action: "stop" | "down", env: Env = process.env, timeoutMs = 300_000):
  Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => {
    execFile(env.STACKS_DOCKER_BIN || "docker", ["compose", "-p", project, action], { env: env as NodeJS.ProcessEnv, timeout: timeoutMs, encoding: "utf8" },
      (err, _out, stderr) => {
        if (!err) return resolve({ ok: true });
        // docker prints progress on stderr too: the first line that looks like an error, else the first line
        const lines = String(stderr ?? "").split("\n").map((s) => s.trim()).filter(Boolean);
        const first = lines.find((s) => /error|denied|cannot|no such|not found|failed/i.test(s)) ?? lines[0] ?? err.message;
        resolve({ ok: false, error: first.replace(/^Error( response from daemon)?:\s*/i, "") });
      });
  });
}
