// The stacks backend: builds the state document every front end renders (the terminal view, the JSON CLI and
// later the desktop app mod), and runs the actions. No terminal and no herdr here: docker through docker.ts,
// liveness through host.ts, rules and shared files through format.ts.
//
// Timing (herdr-plugins/UI.md, Desktop app mods: `state --json` within 1s, aim under 0.5s):
// - docker is only read from the cache (format.ts, docker cache). A cache older than DOCKER_TTL_MS starts one
//   detached refresh (`stacks.ts --refresh`) and state returns the old figures with their age. Only when there
//   is no cache at all does state wait for that refresh, until FIRST_WAIT_MS after the process started.
// - liveness (herdr pane list) is asked inline with a HOST_TIMEOUT_MS limit; it takes 20-60ms.
// - stop and down write a job and run detached (`stacks.ts --job`); they return at once with the row marked
//   as running, and a later state shows the result.
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, statSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  classify, type Classified, DOCKER_TTL_MS, type DockerCache, type Env, formatSize, isRunning, type Job,
  type Jobs, type LiveIndex, readDockerCache, readJobs, readMarks, readUsage, type ResolvedUser, type Section, SECTIONS,
  statePaths, takeNewOrphans, updateJobs, updateMarks, usersOf,
} from "./format.ts";
import { compose, refreshCache } from "./docker.ts";
import { livePanes } from "./host.ts";

export const JSON_VERSION = 1;
/** Without any cache, state waits for the first refresh until this long after the process started. */
export const FIRST_WAIT_MS = 400;
export const HOST_TIMEOUT_MS = 600;
/**
 * Docker figures count as stale only when the last refresh failed or none landed for this long. A cache that
 * refreshes itself is a few seconds old at most while someone looks, so its age alone is no news.
 */
export const STALE_MS = 60_000;
/** A failed stop or down shows on its row for this long, or until the next action on that stack. */
export const FAILED_SHOWN_MS = 10 * 60_000;
const ENTRY = join(import.meta.dirname, "stacks.ts");

// ── host and paths ──────────────────────────────────────────────────────────────────────────────
/** herdr: the herdr TUI (panes, actions). plain: any other terminal, or no terminal at all. */
export type Host = "herdr" | "plain";
export function hostOf(env: Env = process.env): Host {
  if (env.HERDR_ENV === "1" && env.HERDR_SOCKET_PATH) return "herdr";
  return "plain";
}
/**
 * Panel-only state and config. herdr sets HERDR_PLUGIN_STATE_DIR and HERDR_PLUGIN_CONFIG_DIR for its panes and
 * actions; everywhere else (a plain terminal, the CLI called by another program) herdr's own paths for this
 * plugin, so all of them read one config.toml. The data the hooks write lives in format.ts's stateDir.
 */
export function pathsOf(env: Env = process.env) {
  const home = env.HOME || homedir();
  const id = env.HERDR_PLUGIN_ID || "stacks";
  const stateDir = env.HERDR_PLUGIN_STATE_DIR || join(env.XDG_STATE_HOME || join(home, ".local", "state"), "herdr", "plugins", id);
  const configDir = env.HERDR_PLUGIN_CONFIG_DIR || join(env.XDG_CONFIG_HOME || join(home, ".config"), "herdr", "plugins", "config", id);
  return { stateDir, configDir, collapsedPath: join(stateDir, "collapsed.json") };
}
export type Paths = ReturnType<typeof pathsOf>;

// ── the state document ──────────────────────────────────────────────────────────────────────────
export type Action = "focus" | "stop" | "down" | "keep";
export interface StackUser {
  id: string; label: string; // the herdr pane
  status: "live" | "gone" | "unknown"; live: boolean | null;
  agent_status?: string; session_id: string; last_seen: string;
}
export interface StackItem {
  id: string; // the compose project name: unique per docker host, stable across calls
  section: Section;
  kind: "stack";
  status: "orphan" | "in-use" | "kept" | "unattributed" | "stopped";
  text: string; // the project name
  detail: string; // line 1 after the name, as the terminal view shows it: "4.1G  2h"
  state: "running" | "partial" | "stopped";
  containers: { running: number; total: number };
  memory: number; memory_text: string;
  started_at?: string; uptime_minutes?: number; uptime: string;
  working_dir?: string; config_files: string[];
  users: StackUser[];
  job?: { action: "stop" | "down"; status: "running" | "failed"; started: string; error?: string };
  focus?: string; // the pane of the first live user: where "focus" goes (front end only)
  actions: Action[]; // focus (front end), stop, down, keep (commands)
}
export interface StackSection { id: Section; title: string; count: number; summary: string; folded: boolean; empty?: string; items: StackItem[] }
export interface StacksState {
  v: number;
  ts: string;
  title: string; // "stacks"
  summary: string; // the one number that matters: "3 running  9.2G"
  running: number;
  total_memory: number; memory: string;
  docker: { refreshed_at: string | null; age_s: number | null; stale: boolean; refreshing: boolean; error?: string };
  sections: StackSection[];
  herdr: "ok" | "unknown" | "not asked"; // unknown: herdr didn't answer, so no user can become an orphan
  errors: string[];
}

export const TITLES: Record<Section, string> = { orphans: "orphans", "in-use": "in use", kept: "kept", unattributed: "unattributed", stopped: "stopped" };
const STATUS: Record<Section, StackItem["status"]> = { orphans: "orphan", "in-use": "in-use", kept: "kept", unattributed: "unattributed", stopped: "stopped" };
/** Folded by default: already decided, not certain, or not using memory. */
const FOLDED: Section[] = ["kept", "unattributed", "stopped"];
const EMPTY: Record<Section, string> = {
  orphans: "no orphans", "in-use": "no stack has a live user", kept: "nothing kept",
  unattributed: "every running stack has a recorded user", stopped: "no stopped stacks",
};

/** Durations as UI.md wants them: 45min, 2h, 1h30, 3d. */
export function formatDuration(min: number): string {
  min = Math.max(0, Math.round(min));
  if (min < 60) return `${min}min`;
  if (min < 24 * 60) { const h = Math.floor(min / 60), m = min % 60; return m ? `${h}h${String(m).padStart(2, "0")}` : `${h}h`; }
  return `${Math.floor(min / 1440)}d`;
}

function userOf(u: ResolvedUser): StackUser {
  const out: StackUser = {
    id: u.id, label: u.label || u.id, status: u.live === null ? "unknown" : u.live ? "live" : "gone", live: u.live,
    session_id: u.session_id, last_seen: u.last_seen,
  };
  if (u.agent_status) out.agent_status = u.agent_status;
  return out;
}

function itemOf(c: Classified, now: number, job: Job | undefined): StackItem {
  const p = c.project;
  const users = c.users.map(userOf);
  const running = isRunning(p);
  const uptime = running && p.started_at ? (now - Date.parse(p.started_at)) / 60_000 : undefined;
  const live = users.find((u) => u.live === true);
  const busy = !!job && !job.finished;
  const actions: Action[] = [];
  if (live) actions.push("focus");
  if (!busy) {
    // a stopped stack holds no memory and is never acted on from here: shown, nothing more
    if (running) actions.push("stop", "down");
    if (c.section === "orphans") actions.push("keep");
  }
  const memory_text = running ? formatSize(p.memory) : "";
  const uptimeText = uptime === undefined ? "" : formatDuration(uptime);
  const item: StackItem = {
    id: p.name, section: c.section, kind: "stack", status: STATUS[c.section], text: p.name,
    detail: running ? [memory_text, uptimeText].filter(Boolean).join("  ") : `${p.total} stopped`,
    state: !running ? "stopped" : p.running < p.total ? "partial" : "running",
    containers: { running: p.running, total: p.total },
    memory: running ? p.memory : 0, memory_text,
    started_at: running ? p.started_at : undefined, uptime_minutes: uptime === undefined ? undefined : Math.round(uptime), uptime: uptimeText,
    working_dir: p.working_dir, config_files: p.config_files, users,
    job: job ? { action: job.action, status: busy ? "running" : "failed", started: job.started, error: job.error } : undefined,
    focus: live?.id,
    actions,
  };
  for (const k of Object.keys(item) as (keyof StackItem)[]) if (item[k] === undefined) delete item[k];
  if (item.job && item.job.error === undefined) delete item.job.error;
  return item;
}

export interface BuildInput {
  classified: Classified[]; index: LiveIndex | undefined; now: number; errors?: string[]; jobs?: Jobs;
  docker?: { cache?: DockerCache; refreshing?: boolean; wallNow?: number };
}
/** The state document from what docker, the usage log, herdr, the marks and the jobs say. Pure. */
export function buildState(b: BuildInput): StacksState {
  const jobs = b.jobs ?? {};
  const items = b.classified.map((c) => itemOf(c, b.now, jobs[c.project.name]));
  const sections: StackSection[] = SECTIONS.map((id) => {
    const its = items.filter((i) => i.section === id).sort((a, c) => c.memory - a.memory || a.id.localeCompare(c.id));
    const mem = its.reduce((n, i) => n + i.memory, 0);
    const summary = id === "stopped" ? `${its.length}` : `${its.length}${mem ? `  ${formatSize(mem)}` : ""}`;
    return { id, title: TITLES[id], count: its.length, summary, folded: FOLDED.includes(id), ...(its.length ? {} : { empty: EMPTY[id] }), items: its };
  });
  const runningItems = items.filter((i) => i.state !== "stopped");
  const total = runningItems.reduce((n, i) => n + i.memory, 0);
  const cache = b.docker?.cache;
  const age = cache ? Math.max(0, Math.round(((b.docker?.wallNow ?? Date.now()) - Date.parse(cache.ts)) / 1000)) : null;
  const docker: StacksState["docker"] = {
    refreshed_at: cache?.ts ?? null, age_s: age, stale: !!cache?.error || age === null || age * 1000 > STALE_MS, refreshing: !!b.docker?.refreshing,
  };
  if (cache?.error) docker.error = cache.error;
  return {
    v: JSON_VERSION, ts: new Date(b.now).toISOString(), title: "stacks",
    summary: `${runningItems.length} running  ${formatSize(total)}`,
    running: runningItems.length, total_memory: total, memory: formatSize(total),
    docker, sections, herdr: b.index === undefined ? "not asked" : b.index ? "ok" : "unknown", errors: [...(cache?.error ? [cache.error] : []), ...(cache ? [] : ["reading docker, try again in a moment"]), ...(b.errors ?? [])],
  };
}

export const nowOf = (env: Env) => (env.STACKS_NOW ? Date.parse(env.STACKS_NOW) : Date.now());

// ── background work ─────────────────────────────────────────────────────────────────────────────
function spawnDetached(args: string[], env: Env): number | undefined {
  const child = spawn(process.execPath, ["--no-warnings", ENTRY, ...args], { detached: true, stdio: "ignore", env: env as NodeJS.ProcessEnv });
  child.unref();
  return child.pid;
}
const alive = (pid?: number) => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } };

/** Starts one detached docker refresh unless one is running. True when one is running now. */
export function startRefresh(env: Env = process.env): boolean {
  const { refreshLock: lock, dir } = statePaths(env);
  try {
    mkdirSync(dir, { recursive: true });
    if (existsSync(lock) && Date.now() - statSync(lock).mtimeMs < 30_000) return true;
    if (existsSync(lock)) unlinkSync(lock); // its refresher died
    closeSync(openSync(lock, "wx"));
  } catch { return true; } // another reader won the race
  spawnDetached(["--refresh"], env);
  return true;
}
/** The detached refresh: read docker, write the cache, free the lock. */
export async function runRefresh(env: Env = process.env) {
  try { await refreshCache(env); } finally { try { unlinkSync(statePaths(env).refreshLock); } catch { /* gone */ } }
}

/** The detached stop or down: docker, then a fresh cache, then the job is gone or carries its error. */
export async function runJob(action: "stop" | "down", id: string, env: Env = process.env) {
  const r = await compose(id, action, env);
  await refreshCache(env);
  updateJobs(statePaths(env), (j) => {
    if (r.ok) delete j[id];
    else j[id] = { ...(j[id] ?? { action, started: new Date().toISOString() }), finished: new Date().toISOString(), error: r.error };
  });
}

/** Jobs as they stand: a running job whose process died failed; old failures are no longer shown. */
function currentJobs(env: Env): Jobs {
  const out: Jobs = {};
  for (const [id, j] of Object.entries(readJobs(statePaths(env).jobs))) {
    if (!j.finished && !alive(j.pid)) out[id] = { ...j, finished: j.started, error: "interrupted" };
    else if (j.finished && Date.now() - Date.parse(j.finished) > FAILED_SHOWN_MS) continue;
    else out[id] = j;
  }
  return out;
}

// ── loading ─────────────────────────────────────────────────────────────────────────────────────
/** The cached docker projects: refreshes in the background when old, waits a little only when there are none. */
async function dockerOf(env: Env, refresh: boolean): Promise<{ cache?: DockerCache; refreshing: boolean }> {
  const path = statePaths(env).docker;
  let cache = readDockerCache(path);
  let refreshing = false;
  if (refresh && (!cache || Date.now() - Date.parse(cache.ts) > DOCKER_TTL_MS)) refreshing = startRefresh(env);
  if (!cache && refreshing) {
    const end = performance.timeOrigin + FIRST_WAIT_MS;
    while (!cache && Date.now() < end) { await new Promise((r) => setTimeout(r, 50)); cache = readDockerCache(path); }
  }
  return { cache, refreshing: refreshing && (!cache || Date.now() - Date.parse(cache.ts) > DOCKER_TTL_MS) };
}

/** Docker (cached), usage log, liveness and marks, classified. */
export async function gather(env: Env = process.env, o: { refresh?: boolean } = {}) {
  const paths = statePaths(env);
  const docker = await dockerOf(env, o.refresh ?? true);
  const projects = docker.cache?.projects ?? [];
  const records = readUsage(paths.usage);
  // herdr is asked only when some stack has a recorded user
  const index = projects.some((p) => usersOf(p, records).length) ? await livePanes(env, HOST_TIMEOUT_MS) : undefined;
  const errors: string[] = [];
  if (index === null) errors.push("herdr didn't answer: users count as live");
  return { classified: classify(projects, records, index === undefined ? [] : index, readMarks(paths.marks)), index, errors, docker };
}

/** The state document. `refresh: false` (the terminal view, which reads docker itself) never spawns. */
export async function loadState(env: Env = process.env, o: { refresh?: boolean } = {}): Promise<StacksState> {
  const g = await gather(env, o);
  return buildState({ classified: g.classified, index: g.index, now: nowOf(env), errors: g.errors, jobs: currentJobs(env), docker: g.docker });
}

export const allItems = (s: StacksState) => s.sections.flatMap((x) => x.items);
export const findItem = (s: StacksState, id: string) => allItems(s).find((i) => i.id === id);
/** Ids of the stacks in the orphans section, for S and X. */
export const orphanIds = (s: StacksState) => s.sections.find((x) => x.id === "orphans")!.items.map((i) => i.id);

// ── actions ─────────────────────────────────────────────────────────────────────────────────────
export interface ActionResult { ok: boolean; message: string; state: StacksState }

/** Why an action can't run on an item now, or undefined when it can. Shared by the CLI and the view. */
export function whyNot(item: StackItem | undefined, a: Action): string | undefined {
  if (!item) return "that stack is gone";
  if (item.actions.includes(a)) return;
  if (item.job?.status === "running" && a !== "focus") return `${item.job.action === "stop" ? "stopping" : "removing"} already`;
  switch (a) {
    case "focus": return item.section === "orphans" ? "no live user: s stop, d down, x keep" : item.users.length ? "no live user to go to" : "no recorded user";
    case "stop": case "down": return "stopped: left as it is";
    case "keep": return "not an orphan";
  }
}

/**
 * stop, down or keep on some stacks, by id. Checked against the state as it is now, and only projects docker
 * listed are touched. stop and down start a background job and return at once; keep is immediate.
 * The CLI never asks for confirmation; front ends do.
 */
export async function act(action: "stop" | "down" | "keep", ids: string[], env: Env = process.env): Promise<ActionResult> {
  if (!ids.length) return { ok: false, message: `nothing to ${action}`, state: await loadState(env) };
  const before = await loadState(env);
  const done: string[] = [], failed: string[] = [];
  for (const id of ids) {
    const item = findItem(before, id);
    const why = whyNot(item, action);
    if (why) { failed.push(`${id}: ${why}`); continue; }
    if (action === "keep") {
      updateMarks(statePaths(env), (m) => { m.kept[id] = item!.started_at ?? ""; m.notified[id] = item!.started_at ?? ""; });
    } else {
      const started = new Date().toISOString();
      updateJobs(statePaths(env), (j) => { j[id] = { action, started }; });
      const pid = spawnDetached(["--job", action, id], env);
      updateJobs(statePaths(env), (j) => { if (j[id]?.started === started && !j[id].finished) j[id].pid = pid; });
    }
    done.push(id);
  }
  const verb = { stop: "stopping", down: "removing", keep: "kept" }[action];
  const message = [done.length ? `${verb} ${done.join(", ")}` : "", ...failed].filter(Boolean).join("; ");
  return { ok: failed.length === 0, message, state: await loadState(env) };
}

/** Orphans not told about yet for this start; marks them told. The TUI hook and the app mod's poll use it. */
export async function orphansNew(env: Env = process.env): Promise<{ ids: string[]; state: StacksState }> {
  const g = await gather(env);
  const fresh = takeNewOrphans(g.classified, statePaths(env));
  return { ids: fresh.map((c) => c.project.name), state: buildState({ classified: g.classified, index: g.index, now: nowOf(env), errors: g.errors, jobs: currentJobs(env), docker: g.docker }) };
}
