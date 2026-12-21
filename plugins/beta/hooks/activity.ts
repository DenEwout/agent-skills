// Activity hook for auto-journal (specs/auto-journal.md). Registered for UserPromptSubmit, Stop and SessionEnd.
// Cheap and deterministic: appends one line to the scope's activity log, then on Stop/SessionEnd starts the
// journaler detached when the debounce allows. Never blocks or fails the session: every error exits 0.
import { spawn, execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, openSync, readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type Activity, DEBOUNCE_MIN, SKIP_ENV, activityPath, dayOf, journalerStatePath, scopeForCwd, STATE_DIR,
} from "../journaler/format.ts";

const EVENTS: Record<string, Activity["event"]> = { UserPromptSubmit: "prompt", Stop: "stop", SessionEnd: "end" };

/** The Herdr front end this session runs in: the herdr TUI, or the desktop app's terminal backend (hc). */
export function hostOf(env: NodeJS.ProcessEnv): "herdr" | "hc" | undefined {
  if (env.HERDR_ENV === "1") return "herdr";
  if (env.HC_TERMINAL_ID) return "hc";
  return undefined;
}

/** Why this invocation must not log, or undefined when it should. */
export function skipReason(env: NodeJS.ProcessEnv): string | undefined {
  if (!hostOf(env)) return "not in Herdr";
  if (env[SKIP_ENV] === "1") return SKIP_ENV;
  // Verified on Claude Code 2.1.353: interactive sessions run hooks with CLAUDE_CODE_ENTRYPOINT=cli and
  // CLAUDE_CODE_SESSION_ATTENDED=1; `claude -p` uses sdk-cli and 0. HERDR_ENV and HC_TERMINAL_ID both leak into
  // headless children started from such a session, so the host check alone doesn't exclude them.
  if (env.CLAUDE_CODE_ENTRYPOINT && env.CLAUDE_CODE_ENTRYPOINT !== "cli") return "headless";
  if (env.CLAUDE_CODE_SESSION_ATTENDED === "0") return "headless";
  return undefined;
}

function branchOf(cwd: string): string | undefined {
  try {
    const b = execFileSync("git", ["-C", cwd, "rev-parse", "--abbrev-ref", "HEAD"], {
      encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return b && b !== "HEAD" ? b : undefined;
  } catch {
    return undefined;
  }
}

/** True when the last journaler run for this scope finished at least DEBOUNCE_MIN ago (or never ran). */
export function debounceElapsed(scope: string, now: Date): boolean {
  const p = journalerStatePath(scope);
  if (!existsSync(p)) return true;
  try {
    const { finishedAt } = JSON.parse(readFileSync(p, "utf8"));
    return !finishedAt || now.getTime() - new Date(finishedAt).getTime() >= DEBOUNCE_MIN * 60_000;
  } catch {
    return true;
  }
}

/** Starts the journaler in its own session so it outlives the hook timeout and the Claude process. */
export function startJournaler(scope: string, final: boolean, host = hostOf(process.env)) {
  const run = join(dirname(fileURLToPath(import.meta.url)), "..", "journaler", "run.ts");
  mkdirSync(join(STATE_DIR, scope), { recursive: true });
  const log = openSync(join(STATE_DIR, scope, "journaler.log"), "a");
  const child = spawn(process.execPath, [run, "--scope", scope, ...(final ? ["--final"] : [])], {
    detached: true, stdio: ["ignore", log, log], env: { ...process.env, [SKIP_ENV]: "1", AUTO_JOURNAL_HOST: host ?? "" },
  });
  child.unref();
}

export function handle(input: any, env: NodeJS.ProcessEnv, now = new Date()): string {
  const reason = skipReason(env);
  if (reason) return `skip: ${reason}`;
  const event = EVENTS[input?.hook_event_name];
  if (!event || !input.session_id || !input.cwd) return "skip: unknown input";
  const scope = scopeForCwd(input.cwd);
  if (!scope) return "skip: no scope";

  const a: Activity = { ts: isoLocal(now), event, session_id: input.session_id, cwd: input.cwd };
  const branch = branchOf(input.cwd);
  if (branch) a.branch = branch;
  if (input.transcript_path) a.transcript_path = input.transcript_path;
  const p = activityPath(scope.scope, dayOf(now));
  mkdirSync(dirname(p), { recursive: true });
  appendFileSync(p, JSON.stringify(a) + "\n");

  if (event === "end") { startJournaler(scope.scope, true, hostOf(env)); return "logged, final run"; }
  if (event === "stop" && debounceElapsed(scope.scope, now)) { startJournaler(scope.scope, false, hostOf(env)); return "logged, run"; }
  return "logged";
}

/** ISO 8601 in local time with offset, e.g. 2026-12-20T09:05:00.000+01:00. */
export function isoLocal(d: Date): string {
  const off = -d.getTimezoneOffset(), sign = off >= 0 ? "+" : "-", abs = Math.abs(off);
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:` +
    `${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}${sign}${p(Math.floor(abs / 60))}:${p(abs % 60)}`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let raw = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (c) => (raw += c));
  process.stdin.on("end", () => {
    try {
      const out = handle(JSON.parse(raw || "{}"), process.env);
      if (process.env.AUTO_JOURNAL_DEBUG) process.stderr.write(`auto-journal: ${out}\n`);
    } catch (e) {
      if (process.env.AUTO_JOURNAL_DEBUG) process.stderr.write(`auto-journal: ${e}\n`);
    }
    process.exit(0);
  });
}
