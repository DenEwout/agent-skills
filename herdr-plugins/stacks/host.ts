// Every call to herdr goes through here: who am I, which panes are live, notify, and the pane/tab/workspace
// lookups and renames that tidy needs. Byte-identical in herdr-plugins/stacks/host.ts and
// plugins/herdr-tidy/lib/host.ts. Nothing else in the backend knows about herdr.
//
// It uses the `herdr` CLI (which talks to the running server's socket), overridable with STACKS_HERDR_BIN so
// tests run against a fake and never reach the live server.
import { execFile } from "node:child_process";
import type { Env, HerdrPane, LiveIndex, User } from "./format.ts";

/** This process runs in a herdr pane. */
export const inHerdr = (env: Env = process.env) => env.HERDR_ENV === "1" && !!env.HERDR_PANE_ID;
/** This session as a user of a stack: its pane. */
export function selfUser(env: Env = process.env, label = ""): User | undefined {
  return inHerdr(env) ? { id: env.HERDR_PANE_ID!, label } : undefined;
}

function run(args: string[], env: Env, timeoutMs = 4000): Promise<string> {
  const bin = env.STACKS_HERDR_BIN || "herdr";
  return new Promise((resolve, reject) => {
    execFile(bin, args, { env: env as NodeJS.ProcessEnv, timeout: timeoutMs, encoding: "utf8" }, (err, out, stderr) => {
      if (err) reject(new Error(`herdr ${args.slice(0, 2).join(" ")}: ${String(stderr || err.message).trim().split("\n")[0]}`));
      else resolve(out);
    });
  });
}
/** herdr CLI replies are `{ id, result: {...} }` or `{ id, error: {...} }`. */
async function herdr(env: Env, args: string[], timeoutMs = 4000): Promise<any> {
  const j = JSON.parse(await run(args, env, timeoutMs));
  if (j.error) throw new Error(j.error.message ?? JSON.stringify(j.error));
  return j.result;
}

/** All panes, or null when herdr doesn't answer within `timeoutMs` (20-60ms on the VPS). */
export async function livePanes(env: Env = process.env, timeoutMs = 4000): Promise<LiveIndex> {
  try { return (await herdr(env, ["pane", "list"], timeoutMs)).panes ?? []; } catch { return null; }
}

/** A herdr notification (UI.md, Wording: herdr cuts titles at 80 and bodies at 240 characters). */
export async function notify(title: string, body: string, env: Env = process.env): Promise<boolean> {
  try { await run(["notification", "show", title.slice(0, 80), "--body", body.slice(0, 240)], env); return true; }
  catch { return false; }
}

// ── tidy: lookups and renames ───────────────────────────────────────────────────────────────────
export interface HerdrTab { tab_id: string; label?: string; pane_count?: number; workspace_id?: string }
export interface HerdrWorkspace { workspace_id: string; label?: string }
export const paneGet = async (id: string, env: Env = process.env): Promise<HerdrPane> => (await herdr(env, ["pane", "get", id])).pane;
export const tabGet = async (id: string, env: Env = process.env): Promise<HerdrTab> => (await herdr(env, ["tab", "get", id])).tab;
export const workspaceGet = async (id: string, env: Env = process.env): Promise<HerdrWorkspace> => (await herdr(env, ["workspace", "get", id])).workspace;
export async function rename(kind: "pane" | "tab" | "workspace", id: string, label: string, env: Env = process.env) {
  await run([kind, "rename", id, label], env);
}
