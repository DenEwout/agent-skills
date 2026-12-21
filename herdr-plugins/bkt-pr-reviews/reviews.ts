// Review sessions: one record per PR in <data>/reviews/<file>.json, the status shown in the panel, the queue,
// and starting, focusing and cleaning up sessions (spec: "Starting a session", "Cleanup").
// The record is written by the panel (queue), the poller (start, cleanup) and the session itself through
// `cli.ts report` (ready, waiting, failed, posted). Writes are atomic; each writer only touches its own fields.
// Every host call (start, prompt, status, focus, close) goes through sessions.ts; the host is the one the
// review was queued from (herdr TUI, desktop app via hc, or none: a plain terminal prints the command).
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Config, fileOf, parseKey } from "./config.ts";
import { bktAuth, bktCommand, findBkt, NO_TOKEN } from "./bitbucket.ts";
import type { PrEntry } from "./poll.ts";
import { type AgentState, detectHost, type FocusResult, hostFor, type HostDeps, type HostKind, type SessionRef } from "./sessions.ts";
export type { AgentState };

export type Mode = "review" | "feedback";
export interface Review {
  key: string;
  mode: Mode;
  phase: "queued" | "starting" | "started" | "failed";
  queuedAt: string;
  startedAt?: string;
  error?: string; // phase failed: why the start failed
  worktree?: string;
  host?: HostKind; // where the session runs: the host of the view that queued it
  session?: SessionRef;
  promptSent?: boolean;
  now?: boolean; // started from Enter: doesn't wait for a free slot
  dirty?: boolean; // PR closed but the worktree has changes: left alone
  report?: { status: "running" | "ready" | "waiting" | "failed" | "posted"; at: string; artifact?: string; message?: string };
}

// ── records ─────────────────────────────────────────────────────────────────────────────────────
export function readReviews(dir: string): Record<string, Review> {
  const out: Record<string, Review> = {};
  if (!existsSync(dir)) return out;
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".json"))) {
    try { const r = JSON.parse(readFileSync(join(dir, f), "utf8")); if (r.key) out[r.key] = r; } catch { /* half-written: skip */ }
  }
  return out;
}
export function readReview(dir: string, key: string): Review | undefined {
  try { return JSON.parse(readFileSync(join(dir, fileOf(key)), "utf8")); } catch { return undefined; }
}
/** Read-modify-write of one record; `f` returns undefined to delete it. */
export function updateReview(dir: string, key: string, f: (r: Review | undefined) => Review | undefined): Review | undefined {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, fileOf(key));
  const next = f(readReview(dir, key));
  if (!next) { rmSync(path, { force: true }); return undefined; }
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(next, null, 2));
  renameSync(tmp, path);
  return next;
}

export const modeFor = (pr: PrEntry | undefined, meUuid?: string): Mode =>
  pr && meUuid && pr.author.uuid === meUuid ? "feedback" : "review";

/** Queue a review. An existing session is re-prompted on its next scheduling round (a re-review). */
export function queue(dir: string, key: string, mode: Mode, now: string, immediate = false, host: HostKind = detectHost()): Review {
  return updateReview(dir, key, (r) => {
    if (r && r.session && r.session.host !== "none" && (r.phase === "started" || r.phase === "starting"))
      return { ...r, mode, promptSent: false, queuedAt: now, report: undefined };
    return { key, mode, phase: "queued", queuedAt: now, worktree: r?.worktree, host, now: immediate || undefined };
  })!;
}

// ── status shown in the panel (pure) ───────────────────────────────────────────────────────────
export type Status = "new" | "queued" | "running" | "ready" | "waiting" | "failed" | "posted";

export function statusOf(r: Review | undefined, agent: AgentState): { status: Status; detail?: string } {
  if (!r) return { status: "new" };
  if (r.phase === "queued") return { status: "queued" };
  if (r.phase === "failed") return { status: "failed", detail: r.error };
  if (r.phase === "starting") return { status: "running", detail: "preparing the worktree" };
  const rep = r.report;
  if (!r.session || r.session.host === "none") {
    // started by hand, or prepared for a plain terminal: no host to ask, so the report is all we know
    if (rep) {
      const map = { running: "running", ready: "ready", waiting: "waiting", failed: "failed", posted: "posted" } as const;
      return { status: map[rep.status], detail: rep.message };
    }
    return { status: "waiting", detail: r.session?.command ? `run it yourself: ${r.session.command}` : "no session" };
  }
  if (agent === undefined) {
    if (rep?.status === "posted") return { status: "posted", detail: "session closed" };
    if (rep?.status === "ready") return { status: "ready", detail: "session closed" };
    return { status: "failed", detail: "session closed before it reported" };
  }
  if (agent === "blocked") return { status: "waiting", detail: "session asks something" };
  if (!r.promptSent) return { status: "running", detail: "waiting for claude to take the prompt" };
  if (agent === "working") return { status: "running", detail: rep?.message ?? "reviewing" };
  // the host didn't say (slow, or not asked yet): a review that was running still is, as far as we know
  if (agent === "unknown" && (!rep || rep.status === "running")) return { status: "running", detail: rep?.message };
  if (rep?.status === "posted") return { status: "posted", detail: rep.message };
  if (rep?.status === "ready") return { status: "ready", detail: rep.message ?? "report ready, nothing posted" };
  if (rep?.status === "failed") return { status: "failed", detail: rep.message };
  if (rep?.status === "waiting") return { status: "waiting", detail: rep.message };
  return { status: "waiting", detail: "session stopped without a report" };
}

/** Sessions that hold a slot: starting, or started with the agent working or not yet prompted. */
export function runningCount(reviews: Review[], agents: Record<string, AgentState>): number {
  return reviews.filter((r) => r.phase === "starting" || (r.phase === "started" && r.session?.host !== "none" &&
    (agents[r.key] === "working" || (!r.promptSent && agents[r.key] !== undefined)))).length;
}
/** Queued reviews to start now, oldest first, within maxParallel. */
export function toStart(reviews: Review[], agents: Record<string, AgentState>, maxParallel: number): Review[] {
  const free = Math.max(0, maxParallel - runningCount(reviews, agents));
  const queued = reviews.filter((r) => r.phase === "queued").sort((a, b) => a.queuedAt.localeCompare(b.queuedAt));
  const now = queued.filter((r) => r.now);
  return [...now, ...queued.filter((r) => !r.now).slice(0, Math.max(0, free - now.length))];
}

export const promptFor = (r: Review) => `/beta:bkt-pr-review ${r.mode === "feedback" ? "feedback " : ""}${r.key}`;
/**
 * The session's name on its host: `pr-<repo>-<id>`. Hosts take 32 characters at most, so a long repo name is
 * cut and gets a short hash of the key, which keeps two long repos with the same start apart.
 */
export const agentName = (key: string) => {
  const name = `pr-${key.replace(/^[^/]+\//, "").replace(/[^A-Za-z0-9]+/g, "-").toLowerCase()}`.replace(/-+$/, "");
  if (name.length <= 32) return name;
  let h = 2166136261;
  for (const c of key) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
  const id = name.match(/-(\d+)$/)?.[1] ?? "";
  const tail = `-${h.toString(36).padStart(4, "0").slice(-4)}${id ? `-${id}` : ""}`;
  return name.slice(0, name.length - (id ? id.length + 1 : 0)).slice(0, 32 - tail.length).replace(/-+$/, "") + tail;
};
export const worktreePath = (cfg: Config, key: string) => {
  const k = parseKey(key)!;
  return join(cfg.worktreeRoot, `${k.repo}-pr-${k.id}`);
};

/**
 * Where the session starts: the clone root, the folder that holds all clones. That is where I start my own
 * sessions, so claude already trusts it and has its settings and memory; a fresh worktree folder has none of
 * that and can stop at a prompt nobody sees. The skill finds the worktree through `cli.ts show` and cds into
 * it. A worktree outside the clone root can't be reached that way (a cd out of the session's folder doesn't
 * stick), so then the session starts in the worktree itself.
 */
export const sessionDir = (cfg: Config, worktree: string) =>
  worktree.startsWith(cfg.cloneRoot.replace(/\/+$/, "") + "/") ? cfg.cloneRoot : worktree;

// ── I/O: git and the host ──────────────────────────────────────────────────────────────────────
export interface SessionDeps {
  cfg: Config;
  dir: string; // reviews dir
  env: Record<string, string>; // extra env for herdr tabs (hc can't set env without hiding the agent from it)
  log: (s: string) => void;
  hostDeps?: HostDeps; // tests: fake herdr socket and hc runner
  run?: (cmd: string, args: string[], cwd?: string) => Promise<string>;
}
const runDefault = (cmd: string, args: string[], cwd?: string) => new Promise<string>((resolve, reject) => {
  // stdin closed: nothing (bkt, git credential helpers) may prompt from a detached poller
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" }; // git asks on the tty, not stdin
  const p = execFile(cmd, args, { cwd, env, timeout: 300_000, maxBuffer: 16 << 20 }, (e, out) => (e ? reject(e) : resolve(out.toString())));
  p.stdin?.end();
});
const hostOf = (d: { hostDeps?: HostDeps }, kind: HostKind) => hostFor(kind, d.hostDeps);

/** Agent state per session from its host; sessions that no longer exist map to undefined. */
export async function agentStates(reviews: Review[], hostDeps?: HostDeps, timeoutMs?: number): Promise<Record<string, AgentState>> {
  const out: Record<string, AgentState> = {};
  await Promise.all(reviews.filter((r) => r.session && r.session.host !== "none").map(async (r) => {
    const ask = hostFor(r.session!.host, hostDeps).status(r.session!);
    // a slow host counts as "unknown" (not gone), so the row keeps its last report
    out[r.key] = timeoutMs === undefined ? await ask
      : await Promise.race([ask, new Promise<AgentState>((res) => setTimeout(() => res("unknown"), timeoutMs).unref())]);
  }));
  return out;
}

/** Sessions that are live: any view or poller keeps running while one exists. */
export const liveSessions = (reviews: Review[], agents: Record<string, AgentState>) =>
  reviews.filter((r) => r.phase === "starting" || (r.session && r.session.host !== "none" && agents[r.key] !== undefined)).length;

/**
 * Starts a session: clone if missing, fetch, worktree (detached at the PR's source branch, so no local
 * branch is created in my clone), then the review's host starts claude in the clone root (sessionDir) with
 * the skill as first prompt.
 */
export async function startSession(d: SessionDeps, key: string, pr: PrEntry | undefined) {
  const run = d.run ?? runDefault;
  const k = parseKey(key, d.cfg.workspace)!;
  const set = (f: (r: Review) => Review) => updateReview(d.dir, key, (r) => (r ? f(r) : r));
  const r0 = set((r) => ({ ...r, phase: "starting", startedAt: new Date().toISOString(), error: undefined, now: undefined }));
  try {
    if (!pr) throw new Error("PR not in the cache (closed?)");
    const repoDir = join(d.cfg.cloneRoot, k.repo);
    if (!existsSync(repoDir)) {
      d.log(`clone ${k.repo} into ${repoDir}`);
      const cmd = bktCommand(findBkt(d.cfg.bktBin), ["repo", "clone", k.repo, "--workspace", k.workspace, "--dest", repoDir], bktAuth(d.cfg.bktEnvFile));
      if (!cmd) throw new Error(NO_TOKEN);
      await run(cmd[0], cmd[1]);
    }
    const wt = worktreePath(d.cfg, key);
    await run("git", ["-C", repoDir, "fetch", "--quiet", "origin",
      `+refs/heads/${pr.source}:refs/remotes/origin/${pr.source}`, `+refs/heads/${pr.target}:refs/remotes/origin/${pr.target}`]);
    if (!existsSync(wt)) {
      mkdirSync(d.cfg.worktreeRoot, { recursive: true });
      await run("git", ["-C", repoDir, "worktree", "add", "--detach", wt, `origin/${pr.source}`]);
    }
    set((r) => ({ ...r, worktree: wt }));
    const kind = r0?.host ?? "none";
    const res = await hostOf(d, kind).start({
      name: agentName(key), cwd: sessionDir(d.cfg, wt), argv: ["claude", "--model", d.cfg.model, "--effort", d.cfg.effort],
      prompt: promptFor(r0 ?? { key, mode: "review" } as Review), label: `${k.repo}#${k.id}`, workspace: d.cfg.reviewsWorkspace,
      env: kind === "herdr" ? d.env : undefined,
    });
    if (res.message) d.log(`start ${key}: ${res.message}`);
    set((r) => ({ ...r, phase: "started", session: res.ref, promptSent: res.promptSent }));
  } catch (e) {
    d.log(`start ${key} failed: ${(e as Error).message}`);
    set((r) => ({ ...r, phase: "failed", error: (e as Error).message.split("\n")[0].slice(0, 200) }));
  }
}

export async function sendPrompt(d: SessionDeps, key: string) {
  const r = readReview(d.dir, key);
  if (!r?.session) return;
  await hostOf(d, r.session.host).prompt(r.session, promptFor(r));
  updateReview(d.dir, key, (x) => (x ? { ...x, phase: "started", promptSent: true } : x));
}

/**
 * One scheduling round: prompt idle sessions that wait for their prompt, put reviews whose session is gone
 * before it got its prompt back in the queue, then start queued ones.
 */
export async function schedule(d: SessionDeps, prs: Record<string, PrEntry>): Promise<{ live: number; pending: number }> {
  let reviews = Object.values(readReviews(d.dir));
  const agents = await agentStates(reviews, d.hostDeps);
  let requeued = false;
  for (const r of reviews) {
    if (r.phase !== "started" || !r.session || r.session.host === "none" || r.promptSent) continue;
    if (agents[r.key] === "idle") await sendPrompt(d, r.key).catch((e) => d.log(`prompt ${r.key}: ${e.message}`));
    else if (agents[r.key] === undefined) {
      // the tab was closed or the host restarted: without this the review would wait for a prompt forever
      d.log(`session of ${r.key} is gone before it got its prompt: queued again`);
      updateReview(d.dir, r.key, (x) => (x ? { ...x, phase: "queued", session: undefined } : x));
      requeued = true;
    }
  }
  if (requeued) reviews = Object.values(readReviews(d.dir));
  const starts = toStart(reviews, agents, d.cfg.maxParallelReviews);
  for (const r of starts) await startSession(d, r.key, prs[r.key]);
  // sessions that are up but still wait for their first prompt: claude takes a few seconds to accept one, so
  // the caller should come back soon instead of after a full round
  const pending = Object.values(readReviews(d.dir)).filter((r) => r.phase === "started" && r.session && r.session.host !== "none" && !r.promptSent).length;
  return { live: liveSessions(reviews, agents) + starts.length, pending };
}

/** Focus the PR's session on its host: done, a command to attach in this terminal, or a message. */
export async function focusSession(r: Review | undefined, hostDeps?: HostDeps): Promise<FocusResult | undefined> {
  if (!r?.session) return undefined;
  if (r.session.host !== "none" && (await hostFor(r.session.host, hostDeps).status(r.session)) === undefined) return undefined;
  return hostFor(r.session.host, hostDeps).focus(r.session);
}

/**
 * Removes the worktree and ends the session, only when the worktree is clean. Returns a short message. The
 * clone is never removed.
 */
export async function cleanup(d: SessionDeps, key: string): Promise<{ ok: boolean; message: string }> {
  const run = d.run ?? runDefault;
  const r = readReview(d.dir, key);
  const wt = r?.worktree ?? worktreePath(d.cfg, key);
  if (existsSync(wt)) {
    const dirty = (await run("git", ["-C", wt, "status", "--porcelain"]).catch(() => "?")).trim();
    if (dirty) {
      updateReview(d.dir, key, (x) => (x ? { ...x, dirty: true } : x));
      return { ok: false, message: "worktree has changes, left alone" };
    }
    const common = (await run("git", ["-C", wt, "rev-parse", "--git-common-dir"])).trim();
    const repoDir = common.endsWith("/.git") ? common.slice(0, -5) : join(wt, common, "..");
    await run("git", ["-C", repoDir, "worktree", "remove", wt]);
  }
  if (r?.session) await hostOf(d, r.session.host).close(r.session).catch(() => {});
  updateReview(d.dir, key, () => undefined);
  return { ok: true, message: "worktree removed" };
}
