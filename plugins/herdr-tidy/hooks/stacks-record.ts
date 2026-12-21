// Stack attribution hook (specs/herdr-tidy.md, section 2). Registered for PostToolUse on Bash.
// The hook: only checks the gate (keywords in the command, or a call slower than 5s) and starts
// `stacks-record.ts --run` detached, because reading docker takes about a second on the VPS.
// The run: reads the compose projects (and writes the docker cache the stacks panel uses), diffs them with the
// last snapshot under the lock, and appends started / touched / removed records for this session's pane.
import { fileURLToPath } from "node:url";
import { appendUsage, diffSnapshot, KEYWORDS_RE, readSnapshot, SLOW_MS, snapshotOf, statePaths, type UsageRecord, withLock, writeJson } from "../lib/format.ts";
import { refreshCache } from "../lib/docker.ts";
import { paneGet } from "../lib/host.ts";
import { log, readStdin, runInput, skipReason, spawnRun } from "./guard.ts";

const SELF = fileURLToPath(import.meta.url);

/** The Bash call might have started, stopped or used a stack. */
export function gate(command: string, durationMs: number | undefined): boolean {
  return KEYWORDS_RE.test(command) || (durationMs ?? 0) > SLOW_MS;
}

export function hook(input: any, env: NodeJS.ProcessEnv = process.env, spawn = spawnRun): string {
  const why = skipReason(env);
  if (why) return `skip: ${why}`;
  if (input?.hook_event_name !== "PostToolUse" || input.tool_name !== "Bash" || !input.session_id) return "skip: unknown input";
  const command = String(input.tool_input?.command ?? "");
  if (!gate(command, input.duration_ms)) return "skip: gate";
  spawn(SELF, { command: command.slice(0, 8000), cwd: input.cwd ?? "", session_id: input.session_id, pane: env.HERDR_PANE_ID }, env);
  return "started";
}

export interface RunInput { command: string; cwd: string; session_id: string; pane: string }

/** The detached part. Returns the records it appended. */
export async function run(r: RunInput, env: NodeJS.ProcessEnv = process.env, now = new Date()): Promise<UsageRecord[]> {
  const paths = statePaths(env);
  const cache = await refreshCache(env);
  if (cache.error) { log(`stacks-record: ${cache.error}`, env); return []; } // never diff against a failed read
  const events = withLock(paths.lock, () => {
    const prev = readSnapshot(paths.snapshot);
    const ev = diffSnapshot(prev, cache.projects, r.command, r.cwd);
    writeJson(paths.snapshot, snapshotOf(cache.projects, now));
    return ev;
  });
  if (!events.length) return [];
  let label = "";
  try { const p = await paneGet(r.pane, env); label = p.label || p.terminal_title_stripped || ""; } catch { /* herdr away: the id is enough */ }
  const records: UsageRecord[] = events.map((e) => ({
    ts: now.toISOString(), event: e.event, project: e.project, ...(e.working_dir ? { working_dir: e.working_dir } : {}),
    session_id: r.session_id, pane: { id: r.pane, label }, cwd: r.cwd,
  }));
  appendUsage(paths.usage, records);
  return records;
}

if (process.argv[1] === SELF) {
  try {
    if (process.argv.includes("--run")) {
      const recs = await run(runInput() as RunInput);
      if (recs.length) log(`stacks-record: ${recs.map((x) => `${x.event} ${x.project}`).join(", ")}`);
    } else {
      const out = hook(await readStdin());
      if (process.env.HERDR_TIDY_DEBUG) process.stderr.write(`herdr-tidy: ${out}\n`);
    }
  } catch (e) {
    log(`stacks-record: ${(e as Error).message}`);
  }
  process.exit(0);
}
