// A fake machine for tests: a Docker Engine API on a unix socket, cgroup memory files, and fake `docker`,
// `herdr` binaries that log their arguments. Nothing here reaches the real docker or herdr.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface FakeContainer {
  id: string; project: string; service?: string; state: "running" | "exited"; started?: string; memory?: number;
  working_dir?: string; config_files?: string;
}
export interface World {
  dir: string; env: Record<string, string>; containers: FakeContainer[];
  panes(p: object[]): void; herdrDown(): void; delay: number; put(name: string, json: unknown): void;
  log(name: "docker" | "herdr"): string[]; close(): Promise<void>; server: Server;
}

export const c = (project: string, n: number, o: Partial<FakeContainer> = {}): FakeContainer => ({
  id: `${project}-${n}`.padEnd(12, "0"), project, service: `svc${n}`, state: "running", started: "2026-12-20T10:00:00.000000000Z",
  memory: 512 * 1024 * 1024, working_dir: `/code/${project}`, config_files: `/code/${project}/compose.yaml`, ...o,
});

/** A temp folder that is removed when the test process exits. */
export function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  process.on("exit", () => rmSync(d, { recursive: true, force: true }));
  return d;
}

export async function world(containers: FakeContainer[] = []): Promise<World> {
  const dir = tmp("stacks-");
  const fake = join(dir, "fake"), cg = join(dir, "cgroup"), state = join(dir, "state");
  mkdirSync(fake, { recursive: true });
  mkdirSync(cg, { recursive: true });
  const w = { containers, delay: 0 } as World;
  const socket = join(dir, "docker.sock");
  w.server = createServer((req, res) => {
    const url = new URL(req.url!, "http://docker");
    const send = (code: number, body: unknown) => setTimeout(() => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); }, w.delay);
    if (url.pathname === "/containers/json") {
      return send(200, w.containers.map((x) => ({
        Id: x.id, State: x.state,
        Labels: {
          "com.docker.compose.project": x.project, "com.docker.compose.service": x.service ?? "app",
          ...(x.working_dir ? { "com.docker.compose.project.working_dir": x.working_dir } : {}),
          ...(x.config_files ? { "com.docker.compose.project.config_files": x.config_files } : {}),
        },
      })));
    }
    const m = url.pathname.match(/^\/containers\/([^/]+)\/(json|stats)$/);
    const x = m && w.containers.find((y) => y.id === m[1]);
    if (!x) return send(404, { message: "no such container" });
    if (m![2] === "json") return send(200, { Id: x.id, State: { Status: x.state, StartedAt: x.started ?? "0001-01-01T00:00:00Z" } });
    return send(200, { memory_stats: { usage: (x.memory ?? 0) + 1000, stats: { inactive_file: 1000 } } });
  });
  await new Promise<void>((r) => w.server.listen(socket, r));
  // cgroup files for containers whose id starts with "cg" only, so both memory paths get exercised
  const writeCgroups = () => {
    for (const x of w.containers) if (x.id.startsWith("cg")) {
      const d = join(cg, `docker-${x.id}.scope`);
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, "memory.current"), `${(x.memory ?? 0) + 4096}\n`);
      writeFileSync(join(d, "memory.stat"), `anon 1\ninactive_file 4096\nactive_file 2\n`);
    }
  };
  writeCgroups();

  const script = (name: string, body: string) => {
    const p = join(fake, name);
    writeFileSync(p, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${fake}/${name}.log"\n${body}\n`);
    chmodSync(p, 0o755);
    return p;
  };
  // docker: fails for projects with "boom" in the name, like a daemon error would
  const docker = script("docker", `case "$*" in *boom*) echo " Container x Stopping" >&2; echo "Error response from daemon: cannot stop container: boom" >&2; exit 1;; esac\nexit 0`);
  const herdr = script("herdr", [
    `[ -f "${fake}/herdr.down" ] && { echo "herdr: server not running" >&2; exit 1; }`,
    `case "$1 $2" in`,
    `  "pane list") cat "${fake}/panes.json" ;;`,
    `  "pane get") f="${fake}/pane-$3.json"; [ -f "$f" ] && cat "$f" || echo '{"id":"x","error":{"code":"not_found","message":"pane not found"}}' ;;`,
    `  "tab get") cat "${fake}/tab-$3.json" ;;`,
    `  "workspace get") cat "${fake}/workspace-$3.json" ;;`,
    `  *) echo '{"id":"x","result":{}}' ;;`,
    `esac`,
  ].join("\n"));
  w.panes = (p) => writeFileSync(join(fake, "panes.json"), JSON.stringify({ id: "cli:pane:list", result: { panes: p } }));
  w.herdrDown = () => writeFileSync(join(fake, "herdr.down"), "");
  /** A reply file for the fake herdr: pane-<id>.json, tab-<id>.json, workspace-<id>.json. */
  w.put = (name, json) => writeFileSync(join(fake, name), JSON.stringify(json));
  w.panes([]);
  w.log = (name) => { const p = join(fake, `${name}.log`); return existsSync(p) ? readFileSync(p, "utf8").trim().split("\n") : []; };
  w.dir = dir;
  w.env = {
    PATH: process.env.PATH ?? "", HOME: join(dir, "home"),
    STACKS_DOCKER_SOCKET: socket, STACKS_DOCKER_BIN: docker, STACKS_HERDR_BIN: herdr,
    STACKS_CGROUP_ROOT: cg, HERDR_STACKS_STATE_DIR: state, STACKS_NOW: "2026-12-20T12:00:00.000Z",
  };
  w.close = () => new Promise((r) => w.server.close(() => r()));
  return w;
}

/** A usage log line. */
export const rec = (project: string, pane: string, o: Record<string, unknown> = {}) => ({
  ts: "2026-12-20T11:00:00.000Z", event: "started", project, working_dir: `/code/${project}`, session_id: `sess-${pane}`,
  pane: { id: pane, label: `label-${pane}` }, cwd: `/code/${project}`, ...o,
});
/** A herdr pane as `herdr pane list` prints it. */
export const pane = (id: string, o: Record<string, unknown> = {}) => ({
  pane_id: id, label: `label-${id}`, agent: "claude", agent_status: "idle", agent_session: { value: `sess-${id}` },
  tab_id: id.split(":")[0] + ":t1", workspace_id: id.split(":")[0], terminal_title_stripped: "title", ...o,
});
