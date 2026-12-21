// Orphan check hook (specs/herdr-tidy.md, section 3). Registered for Stop and SessionEnd.
// The hook: on SessionEnd (unless the reason is `clear`) always, on Stop at most once per 30 minutes; then
// starts `orphan-check.ts --run` detached. The run: reads docker (and writes the docker cache), asks herdr
// which panes are live, and sends one herdr notification per orphan nobody was told about for this stack start.
// It never stops anything and never opens or focuses a pane.
import { closeSync, mkdirSync, openSync, statSync, utimesSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { classify, orphanNotice, readMarks, readUsage, statePaths, takeNewOrphans, usersOf } from "../lib/format.ts";
import { refreshCache } from "../lib/docker.ts";
import { livePanes, notify } from "../lib/host.ts";
import { log, readStdin, runInput, skipReason, sleep, spawnRun } from "./guard.ts";

const SELF = fileURLToPath(import.meta.url);
export const THROTTLE_MS = 30 * 60_000;
/** After SessionEnd, time for the pane to close or for the agent to leave it. */
export const END_DELAY_MS = 5000;

/** True (and the clock reset) when the last throttled check is at least THROTTLE_MS ago. */
export function throttleElapsed(path: string, now = Date.now()): boolean {
  try { if (now - statSync(path).mtimeMs < THROTTLE_MS) return false; } catch { /* never ran */ }
  try {
    mkdirSync(path.slice(0, path.lastIndexOf("/")), { recursive: true });
    closeSync(openSync(path, "a"));
    utimesSync(path, new Date(now), new Date(now));
  } catch { /* still run */ }
  return true;
}

export function hook(input: any, env: NodeJS.ProcessEnv = process.env, spawn = spawnRun): string {
  const why = skipReason(env);
  if (why) return `skip: ${why}`;
  if (input?.hook_event_name === "SessionEnd") {
    if (input.reason === "clear") return "skip: clear keeps the pane";
    spawn(SELF, { delay: END_DELAY_MS }, env);
    return "started";
  }
  if (input?.hook_event_name !== "Stop") return "skip: unknown input";
  if (!throttleElapsed(statePaths(env).orphanCheck)) return "skip: throttled";
  spawn(SELF, { delay: 0 }, env);
  return "started";
}

/** The detached part. Returns the projects it notified about. */
export async function run(r: { delay?: number }, env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  if (r.delay) await sleep(r.delay);
  const paths = statePaths(env);
  const cache = await refreshCache(env);
  if (cache.error) { log(`orphan-check: ${cache.error}`, env); return []; }
  const records = readUsage(paths.usage);
  if (!cache.projects.some((p) => usersOf(p, records).length)) return [];
  const index = await livePanes(env); // null: herdr away, users unknown, so no orphans
  const fresh = takeNewOrphans(classify(cache.projects, records, index, readMarks(paths.marks)), paths);
  for (const c of fresh) {
    const n = orphanNotice(c);
    if (!(await notify(n.title, n.body, env))) log(`orphan-check: couldn't notify about ${c.project.name}`, env);
  }
  return fresh.map((c) => c.project.name);
}

if (process.argv[1] === SELF) {
  try {
    if (process.argv.includes("--run")) {
      const told = await run(runInput());
      if (told.length) log(`orphan-check: told about ${told.join(", ")}`);
    } else {
      const out = hook(await readStdin());
      if (process.env.HERDR_TIDY_DEBUG) process.stderr.write(`herdr-tidy: ${out}\n`);
    }
  } catch (e) {
    log(`orphan-check: ${(e as Error).message}`);
  }
  process.exit(0);
}
