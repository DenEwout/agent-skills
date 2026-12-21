// What every herdr-tidy hook shares: the gate (only interactive top-level sessions inside the herdr TUI), the
// stdin reader, and starting the slow part detached so the hook returns at once. Never blocks or fails the
// session: hooks.json ends every command in `2>/dev/null || true`, and the hooks exit 0 on any error.
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const SKIP_ENV = "HERDR_TIDY_SKIP";
/** Where the detached part gets its input from: JSON in this variable. */
export const RUN_ENV = "HERDR_TIDY_RUN";

/**
 * Why this invocation must do nothing, or undefined when it should run. The gate of
 * plugins/beta/hooks/activity.ts, herdr only: HERDR_ENV=1 with a pane id. Verified on Claude Code 2.1.353:
 * interactive sessions run hooks with CLAUDE_CODE_ENTRYPOINT=cli and CLAUDE_CODE_SESSION_ATTENDED=1; `claude -p`
 * uses sdk-cli and 0. HERDR_ENV leaks into headless children started from such a session, so it isn't enough.
 */
export function skipReason(env: Record<string, string | undefined>): string | undefined {
  if (env.HERDR_ENV !== "1" || !env.HERDR_PANE_ID) return "not in herdr";
  if (env[SKIP_ENV] === "1") return SKIP_ENV;
  if (env.CLAUDE_CODE_ENTRYPOINT && env.CLAUDE_CODE_ENTRYPOINT !== "cli") return "headless";
  if (env.CLAUDE_CODE_SESSION_ATTENDED === "0") return "headless";
  return undefined;
}

/** ~/.local/state/herdr-tidy: first-prompt markers and the hooks' log. HERDR_TIDY_STATE_DIR in tests. */
export function tidyDir(env: Record<string, string | undefined> = process.env): string {
  if (env.HERDR_TIDY_STATE_DIR) return env.HERDR_TIDY_STATE_DIR;
  return join(env.XDG_STATE_HOME || join(env.HOME || homedir(), ".local", "state"), "herdr-tidy");
}

export function log(line: string, env: Record<string, string | undefined> = process.env) {
  try {
    const d = tidyDir(env);
    mkdirSync(d, { recursive: true });
    appendFileSync(join(d, "hooks.log"), `${new Date().toISOString()} ${line}\n`);
  } catch { /* best effort */ }
}

export function readStdin(): Promise<any> {
  return new Promise((resolve) => {
    let raw = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => (raw += c));
    process.stdin.on("end", () => { try { resolve(JSON.parse(raw || "{}")); } catch { resolve({}); } });
  });
}

/** Starts `file --run` in its own session with `input` in RUN_ENV, so it outlives the hook and the session. */
export function spawnRun(file: string, input: object, env: NodeJS.ProcessEnv = process.env) {
  const child = spawn(process.execPath, ["--no-warnings", file, "--run"], {
    detached: true, stdio: "ignore", env: { ...env, [RUN_ENV]: JSON.stringify(input) },
  });
  child.unref();
}
export const runInput = (env: NodeJS.ProcessEnv = process.env): any => { try { return JSON.parse(env[RUN_ENV] ?? "{}"); } catch { return {}; } };
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
