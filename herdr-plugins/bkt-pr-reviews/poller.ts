// The background poller. Modes:
//   node poller.ts --start        start a detached poller unless a live one holds the lock (the [[startup]] hook,
//                                 the panel and `cli.ts poll` all use this)
//   node poller.ts --run          the poller loop itself (foreground; --start runs this detached)
//   node poller.ts --once         one poll, then exit (development)
//
// Every 15s (2s while a session waits for its first prompt) it schedules review sessions; every poll_minutes it polls Bitbucket, every sweep_minutes it sweeps.
// SIGUSR1 or a <data>/poll.request file asks for a poll now. Its lifetime isn't tied to any host: it exits
// after idle_minutes with no open view (heartbeats in <data>/views/) and no live review session, and the next
// view, launcher, `cli.ts poll` or herdr startup hook starts it again.
import { spawn } from "node:child_process";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Bitbucket, bktRunner, findBkt } from "./bitbucket.ts";
import { dataDirOf, loadConfig, paths, viewsAlive, writePointer } from "./config.ts";
import { poll, readCache, writeCache, type PrEntry } from "./poll.ts";
import { cleanup, readReviews, schedule, type SessionDeps } from "./reviews.ts";
import { hostFor } from "./sessions.ts";

const here = dirname(fileURLToPath(import.meta.url));
const dataDir = dataDirOf();
const P = paths(dataDir);
const { config: cfg, warnings } = loadConfig();
mkdirSync(dataDir, { recursive: true });
const log = (s: string) => { try { appendFileSync(P.log, `${new Date().toISOString()} ${s}\n`); } catch { /* best effort */ } };

// ── lock ────────────────────────────────────────────────────────────────────────────────────────
export function lockHolder(path = P.lock): number | undefined {
  try {
    const pid = JSON.parse(readFileSync(path, "utf8")).pid;
    process.kill(pid, 0);
    return pid;
  } catch { return undefined; }
}
function takeLock(): boolean {
  for (let i = 0; i < 2; i++) {
    try {
      const fd = openSync(P.lock, "wx");
      writeFileSync(fd, JSON.stringify({ pid: process.pid, started: new Date().toISOString() }));
      closeSync(fd);
      return true;
    } catch {
      if (lockHolder()) return false;
      rmSync(P.lock, { force: true }); // stale lock of a dead poller
    }
  }
  return false;
}

/** Starts a detached poller if none is alive. Returns its pid (existing or new). */
export function startDetached(): { pid?: number; started: boolean } {
  const pid = lockHolder();
  if (pid) return { pid, started: false };
  const out = openSync(P.log, "a");
  const child = spawn(process.execPath, ["--no-warnings", join(here, "poller.ts"), "--run"], {
    detached: true, stdio: ["ignore", out, out], cwd: here, env: process.env,
  });
  child.unref();
  return { pid: child.pid, started: true };
}

// ── loop ────────────────────────────────────────────────────────────────────────────────────────
async function notify(fresh: PrEntry[], first: boolean) {
  if (!fresh.length) return;
  const one = fresh.length === 1 ? fresh[0] : undefined;
  const title = one
    ? `bkt-pr-reviews: ${one.need!.section === "mine" ? "feedback on" : one.need!.rereview ? "re-review" : one.need!.section === "mention" ? "mention in" : "review"} ${one.repo}#${one.id}`
    : `bkt-pr-reviews: ${fresh.length} PRs ${first ? "need you" : "newly need you"}`;
  const body = one ? `${one.title} · ${one.need!.reason}` : fresh.slice(0, 4).map((p) => `${p.repo}#${p.id} ${p.need!.reason}`).join("; ");
  // only the herdr TUI has notifications; elsewhere "pending rows first" in the view is the signal
  if (!(await hostFor("herdr").notify(title, body))) log(`no notification host for: ${title}`);
}

async function pollOnce(sweep: boolean) {
  const prev = readCache(P.cache, cfg.workspace);
  const bb = new Bitbucket({ run: bktRunner(cfg.bktEnvFile, findBkt(cfg.bktBin)), budget: cfg.callBudget, calls: prev.calls, log });
  const before = bb.calls.count;
  const tracked = new Set(Object.keys(readReviews(P.reviews)));
  const r = await poll(prev, { bb, cfg, now: Date.now(), sweep, tracked, log });
  writeCache(P.cache, r.cache);
  log(`${sweep ? "sweep" : "poll"} done: ${bb.calls.count - before} call(s), ${bb.calls.count} this hour, ` +
    `${Object.values(r.cache.prs).filter((p) => p.need).length} need me${r.cache.lastError ? `, error: ${r.cache.lastError.message}` : ""}`);
  return r;
}

async function run() {
  if (!takeLock()) { log(`poller already running (pid ${lockHolder()}), exit`); return; }
  const release = () => { try { if (JSON.parse(readFileSync(P.lock, "utf8")).pid === process.pid) rmSync(P.lock); } catch { /* gone */ } };
  process.on("exit", release);
  for (const s of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(s, () => process.exit(0));
  log(`poller started (pid ${process.pid}, workspace ${cfg.workspace})${warnings.length ? `; ${warnings.join("; ")}` : ""}`);

  let wake: () => void = () => {};
  let pollNow = true;
  process.on("SIGUSR1", () => { pollNow = true; wake(); });
  process.on("SIGUSR2", () => wake()); // schedule sessions now, no poll
  const deps: SessionDeps = {
    cfg, dir: P.reviews, log,
    env: { BKT_PR_REVIEWS_STATE: dataDir, BKT_PR_REVIEWS_CLI: join(here, "cli.ts") },
  };
  writePointer(dataDir, here);
  let busy = false;
  let lastActive = Date.now();
  let soon = false;
  for (;;) {
    if (!busy) {
      busy = true;
      try {
        const cache = readCache(P.cache, cfg.workspace);
        const now = Date.now();
        if (existsSync(P.pollRequest)) { pollNow = true; rmSync(P.pollRequest, { force: true }); }
        const due = !cache.lastAttempt || now - Date.parse(cache.lastAttempt) >= cfg.pollMinutes * 60_000;
        if (pollNow || due) {
          pollNow = false;
          const sweep = !cache.lastSweep || now - Date.parse(cache.lastSweep) >= cfg.sweepMinutes * 60_000;
          const r = await pollOnce(sweep);
          await notify(r.fresh, !cache.lastPoll);
          for (const key of r.closed) {
            const c = await cleanup(deps, key).catch((e) => ({ ok: false, message: e.message }));
            log(`closed ${key} (${r.cache.closed[key]?.state}): ${c.message}`);
          }
        }
        const { live, pending } = await schedule(deps, readCache(P.cache, cfg.workspace).prs);
        soon = pending > 0;
        if (live > 0 || viewsAlive(dataDir) > 0) lastActive = Date.now();
        else if (Date.now() - lastActive >= cfg.idleMinutes * 60_000) { log(`no view and no live session for ${cfg.idleMinutes}min, exit`); return; }
      } catch (e) {
        log(`loop: ${(e as Error).stack ?? e}`);
      } finally { busy = false; }
    }
    // a session that waits for its first prompt is looked at again in 2s, not after a whole round
    await new Promise<void>((r) => { const t = setTimeout(r, soon ? 2_000 : 15_000); wake = () => { clearTimeout(t); r(); }; });
  }
}

/** Ask the poller to schedule review sessions now (starting it if needed). */
export function requestSchedule(): { pid?: number; started: boolean } {
  const r = startDetached();
  if (r.pid && !r.started) try { process.kill(r.pid, "SIGUSR2"); } catch { /* next round, within 15s */ }
  return r;
}

/** Ask the running poller for a poll now (starting one if needed). */
export function requestPoll(): { pid?: number; started: boolean } {
  writeFileSync(P.pollRequest, new Date().toISOString());
  const r = startDetached();
  if (r.pid && !r.started) try { process.kill(r.pid, "SIGUSR1"); } catch { /* it reads the request file */ }
  return r;
}

// ── entry ───────────────────────────────────────────────────────────────────────────────────────
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const a = process.argv.slice(2);
  if (a.includes("--start")) {
    const r = startDetached();
    console.log(r.started ? `poller started (pid ${r.pid})` : `poller already running (pid ${r.pid})`);
  } else if (a.includes("--run")) {
    run().then(() => process.exit(0), (e) => { log(`fatal: ${e.stack ?? e}`); process.exit(1); });
  } else if (a.includes("--once")) {
    pollOnce(a.includes("--sweep")).then((r) => { console.log(JSON.stringify({ calls: r.cache.calls, error: r.cache.lastError, need: Object.values(r.cache.prs).filter((p) => p.need).length })); });
  } else {
    console.error("usage: poller.ts --start | --run | --once [--sweep]");
    process.exit(2);
  }
}
