// Contract between the herdr-tidy Claude plugin (hooks write) and the stacks backend (reads, acts).
// Spec: specs/herdr-tidy.md. This file exists twice, byte-identical:
//   herdr-plugins/stacks/format.ts   and   plugins/herdr-tidy/lib/format.ts
// a test keeps them the same. No terminal, no herdr, no docker calls here: paths, schemas, the snapshot
// diff, the user and orphan rules, and the few files both sides write (usage log, snapshot, marks).
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const FORMAT_VERSION = 1;
export type Env = Record<string, string | undefined>;

// ── paths ───────────────────────────────────────────────────────────────────────────────────────
/** ~/.local/state/herdr-stacks, or HERDR_STACKS_STATE_DIR (tests). Hooks have no herdr plugin dirs. */
export function stateDir(env: Env = process.env): string {
  if (env.HERDR_STACKS_STATE_DIR) return env.HERDR_STACKS_STATE_DIR;
  const home = env.HOME || homedir();
  return join(env.XDG_STATE_HOME || join(home, ".local", "state"), "herdr-stacks");
}
export function statePaths(env: Env = process.env) {
  const d = stateDir(env);
  return {
    dir: d,
    usage: join(d, "usage.jsonl"), // one UsageRecord per line, append only
    snapshot: join(d, "snapshot.json"), // the last project list a hook saw
    marks: join(d, "marks.json"), // notified and kept, per stack start
    lock: join(d, "state.lock"), // guards snapshot and marks read-modify-write
    orphanCheck: join(d, "orphan-check.last"), // mtime: the last throttled orphan check
    docker: join(d, "docker.json"), // DockerCache: the last project list read from docker
    refreshLock: join(d, "refresh.lock"), // held by the one background refresh that may run
    jobs: join(d, "jobs.json"), // Jobs: stop and down running in the background, and their failures
  };
}

// ── docker cache ────────────────────────────────────────────────────────────────────────────────
// Docker is slow on a loaded machine (the bare container list takes 0.5-1.4s on the VPS), and `state` must
// answer within a second. So every reader uses this cache, and whoever reads docker writes it: the background
// refresh `state` starts when the cache is older than DOCKER_TTL_MS, the terminal view's own poll, and the
// hook's snapshot job.
export const DOCKER_TTL_MS = 5000;
export interface DockerCache { v: number; ts: string; projects: Project[]; error?: string }
export const readDockerCache = (path: string): DockerCache | undefined => readJson<DockerCache | undefined>(path, undefined);

// ── jobs ────────────────────────────────────────────────────────────────────────────────────────
/** A stop or down in the background. Gone when it worked (docker then says so); kept with its error when not. */
export interface Job { action: "stop" | "down"; started: string; pid?: number; finished?: string; error?: string }
export type Jobs = Record<string, Job>; // project → its last job
export const readJobs = (path: string): Jobs => readJson<Jobs>(path, {});
export function updateJobs(paths: StatePaths, f: (j: Jobs) => void): Jobs {
  return withLock(paths.lock, () => {
    const j = readJobs(paths.jobs);
    f(j);
    writeJson(paths.jobs, j);
    return j;
  });
}
export type StatePaths = ReturnType<typeof statePaths>;

// ── schema ──────────────────────────────────────────────────────────────────────────────────────
/** A user of a stack: the herdr pane a Claude session ran in. */
export interface User { id: string; label: string }
export type UsageEvent = "started" | "touched" | "removed";
export interface UsageRecord {
  ts: string; // ISO 8601
  event: UsageEvent;
  project: string;
  working_dir?: string;
  session_id: string;
  pane: User;
  cwd: string;
}

/** One compose project as docker reports it now. */
export interface Project {
  name: string;
  running: number; // containers running
  total: number; // containers in the project
  working_dir?: string;
  config_files: string[];
  started_at?: string; // earliest StartedAt of the running containers: this start of the stack
  memory: number; // bytes in use by the running containers
}
export const isRunning = (p: Pick<Project, "running">) => p.running > 0;

export interface Snapshot {
  v: number;
  ts: string;
  projects: Record<string, { running: boolean; started_at?: string; working_dir?: string }>;
}
export function snapshotOf(projects: Project[], now: Date): Snapshot {
  const out: Snapshot = { v: FORMAT_VERSION, ts: now.toISOString(), projects: {} };
  for (const p of projects) out.projects[p.name] = { running: isRunning(p), started_at: p.started_at, working_dir: p.working_dir };
  return out;
}

// ── snapshot diff ───────────────────────────────────────────────────────────────────────────────
/** Words in a Bash command that make the hook take a snapshot even when the call was quick. */
export const KEYWORDS_RE = /docker|compose|e2e|testcontainers/i;
export const SLOW_MS = 5000;

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const inside = (child: string, parent: string) => child === parent || child.startsWith(parent.endsWith("/") ? parent : `${parent}/`);

/** The command names the project, names its working dir, or ran from inside it. */
export function mentions(p: { name: string; working_dir?: string }, command: string, cwd: string): boolean {
  if (new RegExp(`(^|[^\\w-])${esc(p.name)}([^\\w-]|$)`).test(command)) return true;
  if (!p.working_dir) return false;
  if (command.includes(p.working_dir)) return true;
  if (cwd && inside(cwd, p.working_dir)) return true;
  // a repo-level command (an e2e script, a build target) whose stack lives in a subfolder of the repo
  return !!cwd && inside(p.working_dir, cwd) && KEYWORDS_RE.test(command);
}

/**
 * What changed between the last snapshot and now, as seen after one Bash call.
 * - started: new and running, stopped before and running now, or restarted (a later start time)
 * - touched: still the same start, and the command names it or ran from its folder
 * - removed: gone from docker
 * Without a previous snapshot nothing counts as started: stacks from before the install stay unattributed.
 */
export function diffSnapshot(prev: Snapshot | undefined, now: Project[], command: string, cwd: string):
  { event: UsageEvent; project: string; working_dir?: string }[] {
  const out: { event: UsageEvent; project: string; working_dir?: string }[] = [];
  for (const p of now) {
    const was = prev?.projects[p.name];
    const restarted = !!(was?.started_at && p.started_at && Date.parse(p.started_at) > Date.parse(was.started_at));
    if (prev && isRunning(p) && (!was || !was.running || restarted)) out.push({ event: "started", project: p.name, working_dir: p.working_dir });
    else if (mentions(p, command, cwd)) out.push({ event: "touched", project: p.name, working_dir: p.working_dir });
  }
  if (prev) for (const name of Object.keys(prev.projects))
    if (!now.some((p) => p.name === name)) out.push({ event: "removed", project: name, working_dir: prev.projects[name].working_dir });
  return out;
}

// ── users and liveness ──────────────────────────────────────────────────────────────────────────
/** A pane as `herdr pane list` prints it. */
export interface HerdrPane { pane_id: string; label?: string; agent?: string; agent_status?: string; agent_session?: { value?: string }; terminal_title_stripped?: string; tab_id?: string; workspace_id?: string; cwd?: string }
/** The panes herdr has now; null when herdr couldn't be asked. */
export type LiveIndex = HerdrPane[] | null;

/** A user as the backend shows it: where it is now and whether it still counts. live null: unknown. */
export interface ResolvedUser extends User { live: boolean | null; session_id: string; agent_status?: string; last_seen: string }

/** A started or touched record since the stack's current start makes its pane a user. */
export function usersOf(p: Pick<Project, "name" | "started_at">, records: UsageRecord[]): (User & { session_id: string; last_seen: string })[] {
  const since = p.started_at ? Date.parse(p.started_at) : -Infinity;
  const byUser = new Map<string, User & { session_id: string; last_seen: string }>();
  for (const r of records) {
    if (r.project !== p.name || (r.event !== "started" && r.event !== "touched")) continue;
    if (Date.parse(r.ts) < since) continue;
    byUser.set(r.pane.id, { ...r.pane, session_id: r.session_id, last_seen: r.ts });
  }
  return [...byUser.values()];
}

/**
 * Is this user still there: its pane exists and hosts an agent, or a pane hosting an agent carries the
 * recorded session (a pane moved to another workspace gets a new id). /clear and resume keep the pane, so
 * they don't count as leaving. herdr not answering gives null: unknown is never treated as gone.
 */
export function resolveUser(u: User & { session_id: string; last_seen: string }, index: LiveIndex): ResolvedUser {
  if (!index) return { ...u, live: null };
  const pane = index.find((p) => p.pane_id === u.id && p.agent) ?? index.find((p) => p.agent && p.agent_session?.value === u.session_id);
  if (!pane) return { ...u, live: false };
  return { ...u, id: pane.pane_id, label: pane.label || pane.terminal_title_stripped || u.label, live: true, agent_status: pane.agent_status };
}

// ── the orphan rule ─────────────────────────────────────────────────────────────────────────────
export type Section = "orphans" | "in-use" | "kept" | "unattributed" | "stopped";
export const SECTIONS: Section[] = ["orphans", "in-use", "kept", "unattributed", "stopped"];
export interface Marks { notified: Record<string, string>; kept: Record<string, string> } // project → started_at
export const startKey = (p: Pick<Project, "started_at">) => p.started_at ?? "";

/**
 * - stopped: no container running (never an orphan, it holds no memory)
 * - unattributed: no recorded user since this start
 * - in-use: a user is live, or herdr couldn't be asked
 * - kept: all users gone, and kept for this start
 * - orphans: all users gone
 */
export function sectionOf(p: Project, users: ResolvedUser[], marks: Marks): Section {
  if (!isRunning(p)) return "stopped";
  if (!users.length) return "unattributed";
  if (users.some((u) => u.live !== false)) return "in-use";
  if (marks.kept[p.name] === startKey(p)) return "kept";
  return "orphans";
}

export interface Classified { project: Project; users: ResolvedUser[]; section: Section }
export function classify(projects: Project[], records: UsageRecord[], index: LiveIndex, marks: Marks): Classified[] {
  return projects.map((p) => {
    const users = usersOf(p, records).map((u) => resolveUser(u, index));
    return { project: p, users, section: sectionOf(p, users, marks) };
  });
}
/** Orphans nobody was told about for this start yet. */
export const newOrphans = (c: Classified[], marks: Marks) =>
  c.filter((x) => x.section === "orphans" && marks.notified[x.project.name] !== startKey(x.project));
/** New orphans, marked as told about. The hook and `stacks orphans --new` both go through this. */
export function takeNewOrphans(c: Classified[], paths: StatePaths): Classified[] {
  let out: Classified[] = [];
  updateMarks(paths, (m) => {
    out = newOrphans(c, m);
    for (const x of out) m.notified[x.project.name] = startKey(x.project);
  });
  return out;
}
/** Sizes as UI.md wants them: 512M, 4.1G. */
export function formatSize(bytes: number): string {
  const mb = bytes / 1024 / 1024;
  if (mb < 1000) return `${Math.round(mb)}M`;
  return `${(mb / 1024).toFixed(1)}G`;
}
/** The herdr notification for one orphan (UI.md, Wording: "<plugin>: <what happened>", then the detail). */
export function orphanNotice(c: Classified): { title: string; body: string } {
  return { title: `stacks: ${c.project.name} has no users`, body: `${formatSize(c.project.memory)} in use · open the stacks panel: s stop, d down, x keep` };
}

// ── files ───────────────────────────────────────────────────────────────────────────────────────
export function readUsage(path: string): UsageRecord[] {
  if (!existsSync(path)) return [];
  const out: UsageRecord[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* a torn line: skip it */ }
  }
  return out;
}
export function appendUsage(path: string, records: UsageRecord[]) {
  if (!records.length) return;
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, records.map((r) => JSON.stringify(r) + "\n").join(""));
}
export function readJson<T>(path: string, fallback: T): T {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return fallback; }
}
/** Through a temp file and rename, so a reader never sees half a file. */
export function writeJson(path: string, data: unknown) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n");
  renameSync(tmp, path);
}
export const readSnapshot = (path: string): Snapshot | undefined => readJson<Snapshot | undefined>(path, undefined);
export function readMarks(path: string): Marks {
  const m = readJson<Partial<Marks>>(path, {});
  return { notified: m.notified ?? {}, kept: m.kept ?? {} };
}

/**
 * An exclusive lock file (Node has no flock). A lock older than `staleMs` is taken over: its holder died.
 * Waits at most `waitMs`, then runs anyway: a lost update is better than a hook that hangs.
 */
export function withLock<T>(path: string, f: () => T, waitMs = 5000, staleMs = 30_000): T {
  mkdirSync(dirname(path), { recursive: true });
  const end = Date.now() + waitMs;
  let fd: number | undefined;
  while (fd === undefined) {
    try { fd = openSync(path, "wx"); break; } catch { /* held */ }
    try { if (Date.now() - statSync(path).mtimeMs > staleMs) { unlinkSync(path); continue; } } catch { continue; }
    if (Date.now() > end) break;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
  try { return f(); } finally {
    if (fd !== undefined) { closeSync(fd); try { unlinkSync(path); } catch { /* gone */ } }
  }
}
export function updateMarks(paths: StatePaths, f: (m: Marks) => void): Marks {
  return withLock(paths.lock, () => {
    const m = readMarks(paths.marks);
    f(m);
    writeJson(paths.marks, m);
    return m;
  });
}
