// The actions every front end offers, in one place: the terminal view (panel.ts) and the JSON CLI (cli.ts)
// both call these, so another program only has to call the CLI. Each action returns
// { ok, message } plus what a front end needs to finish it (a URL to open, a command to attach).
import type { Config } from "./config.ts";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { dataDirOf, fileOf, isDemo, keyOf, loadConfig, paths, parseKey } from "./config.ts";
import type { Section } from "./derive.ts";
import { type Data, hasSession, queueable, rowStatus, sectionQueue, snapshot, type StateJson } from "./model.ts";
import { readCache } from "./poll.ts";
import { lockHolder, requestPoll, requestSchedule } from "./poller.ts";
import { agentStates, cleanup as cleanupReview, focusSession, modeFor, queue as queueReview, readReviews, type SessionDeps } from "./reviews.ts";
import { detectHost, type HostDeps, type HostKind } from "./sessions.ts";

export interface Ctx {
  cfg: Config;
  dataDir: string;
  P: ReturnType<typeof paths>;
  host: HostKind; // where new sessions start: the front end's host, or --host from the CLI
  now: () => number;
  log: (s: string) => void;
  hostDeps?: HostDeps;
  env?: Record<string, string>;
  demo: boolean; // demo.sh: no poller, no sessions, no git (config.ts, isDemo)
  schedule: () => unknown; // ask the poller to start sessions now (starts it if needed)
  poll: () => { started: boolean }; // ask for a poll now
}
export function context(o: Partial<Ctx> = {}): Ctx {
  const dataDir = o.dataDir ?? dataDirOf();
  const c: Ctx = {
    cfg: o.cfg ?? loadConfig().config, dataDir, P: paths(dataDir), host: o.host ?? detectHost(),
    now: o.now ?? (() => (process.env.BKT_PR_REVIEWS_NOW ? Date.parse(process.env.BKT_PR_REVIEWS_NOW) : Date.now())),
    log: o.log ?? (() => {}), hostDeps: o.hostDeps, env: o.env,
    demo: o.demo ?? isDemo(),
    schedule: o.schedule ?? requestSchedule, poll: o.poll ?? requestPoll,
  };
  if (c.demo) { c.schedule = () => {}; c.poll = () => ({ started: false }); }
  return c;
}

/** `agentTimeoutMs`: per-session limit on asking a host, so `state` answers within a second (UI.md, Layers). */
export async function load(ctx: Ctx, withAgents = true, agentTimeoutMs = 600): Promise<Data> {
  const reviews = readReviews(ctx.P.reviews);
  const live = Object.values(reviews).filter((r) => r.session);
  return {
    cache: readCache(ctx.P.cache, ctx.cfg.workspace), reviews,
    agents: withAgents && live.length ? await agentStates(live, ctx.hostDeps, agentTimeoutMs) : {},
    pollerPid: lockHolder(ctx.P.lock), now: ctx.now(), staleDays: ctx.cfg.staleDays,
  };
}
export const state = async (ctx: Ctx): Promise<StateJson> => snapshot(await load(ctx));

export interface Result { ok: boolean; message: string; url?: string; attach?: string[]; command?: string; queued?: string[] }

/** "<ws>/<repo>#<id>" or "<repo>#<id>" in the configured workspace, to the stable item id. */
export function resolve(ctx: Ctx, ref: string): string | undefined {
  const k = parseKey(ref, ctx.cfg.workspace);
  return k ? keyOf(k.workspace, k.repo, k.id) : undefined;
}
const short = (key: string) => key.replace(/^[^/]+\//, "");

export function queue(ctx: Ctx, d: Data, keys: string[]): Result {
  const todo = keys.filter((k) => d.cache.prs[k]?.need && queueable(d, k));
  if (!todo.length) return { ok: false, message: keys.length === 1 && d.cache.prs[keys[0]] ? "already queued or running" : "nothing to queue", queued: [] };
  const at = new Date(ctx.now()).toISOString();
  for (const k of todo) queueReview(ctx.P.reviews, k, modeFor(d.cache.prs[k], d.cache.me?.uuid), at, false, ctx.host);
  ctx.schedule();
  const demo = ctx.demo ? " (demo: nothing starts)" : "";
  return { ok: true, message: (todo.length === 1 ? `queued ${short(todo[0])}` : `queued ${todo.length} reviews`) + demo, queued: todo };
}
export const queueSection = (ctx: Ctx, d: Data, section: Section): Result => {
  const keys = sectionQueue(d, section);
  return keys.length ? queue(ctx, d, keys) : { ok: false, message: "nothing to queue in this section", queued: [] };
};

/**
 * Enter: focus the PR's session, or start one now (no waiting for a free slot). `attach` is a command the
 * front end runs in its own terminal (hc); `command` is what to run by hand where no host can start one.
 */
export async function enter(ctx: Ctx, d: Data, key: string): Promise<Result> {
  if (!d.cache.prs[key]) return { ok: false, message: "unknown pr" };
  if (ctx.demo) return { ok: false, message: "demo: no review sessions are started" };
  const r = d.reviews[key];
  const f = await focusSession(r, ctx.hostDeps).catch(() => undefined);
  if (f && "done" in f) return { ok: true, message: `focused ${short(key)}` };
  if (f && "attach" in f) return { ok: true, message: `attach: ${f.attach.join(" ")}`, attach: f.attach };
  if (f && "message" in f) return { ok: true, message: f.message, command: r?.session?.command };
  // a finished review whose session was closed: a new session would drop its report, so that takes an explicit s
  if (r?.phase === "started" && r.report?.artifact && !rowStatus(d, key).outdated) return { ok: false, message: "session closed: a report, s review again" };
  const at = r?.phase === "queued" || r?.phase === "starting" ? r.queuedAt : new Date(ctx.now()).toISOString();
  queueReview(ctx.P.reviews, key, r?.mode ?? modeFor(d.cache.prs[key], d.cache.me?.uuid), at, true, r?.host ?? ctx.host);
  ctx.schedule();
  return { ok: true, message: hasSession(r) ? "starting" : "starting a session, enter again to focus it" };
}

export function openPr(d: Data, key: string): Result {
  const p = d.cache.prs[key];
  return p ? { ok: true, message: `pr: ${p.url}`, url: p.url } : { ok: false, message: "unknown pr" };
}
export function artifact(d: Data, key: string): Result {
  const u = d.reviews[key]?.report?.artifact;
  return u ? { ok: true, message: `report: ${u}`, url: u } : { ok: false, message: "no report yet: s queues a review" };
}

export async function cleanup(ctx: Ctx, d: Data, key: string): Promise<Result> {
  if (!d.reviews[key]) return { ok: false, message: "no worktree or session for this PR" };
  if (ctx.demo) { rmSync(join(ctx.P.reviews, fileOf(key)), { force: true }); return { ok: true, message: "demo: removed the record, no git" }; }
  return cleanupReview(sessionDeps(ctx), key).catch((e) => ({ ok: false, message: (e as Error).message }));
}

export function refresh(ctx: Ctx): Result {
  if (ctx.demo) return { ok: true, message: "demo: no polling, the data is synthetic" };
  const r = ctx.poll();
  return { ok: true, message: r.started ? "poller started, polling" : "polling" };
}

export function sessionDeps(ctx: Ctx): SessionDeps {
  return { cfg: ctx.cfg, dir: ctx.P.reviews, log: ctx.log, env: ctx.env ?? {}, hostDeps: ctx.hostDeps };
}
