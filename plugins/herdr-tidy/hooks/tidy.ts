// Tidy hook (specs/herdr-tidy.md, section 1). Registered for UserPromptSubmit.
// The hook: first prompt of a session only (a marker per session id), then starts `tidy.ts --run` detached.
// The run: waits for Claude's terminal title, then names this session's pane, tab and workspace, each only if
// its label is still a default one. Never another session's things, never a layout change.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { livePanes, paneGet, rename, tabGet, workspaceGet } from "../lib/host.ts";
import { log, readStdin, runInput, skipReason, sleep, spawnRun, tidyDir } from "./guard.ts";
import { isDefaultLabel, slugify, titleReady, workspaceLabel } from "./naming.ts";

const SELF = fileURLToPath(import.meta.url);
export const TITLE_WAIT_MS = 60_000;

/** The hook part: cheap, returns at once. Returns what it did, for tests and the debug log. */
export function hook(input: any, env: NodeJS.ProcessEnv = process.env, spawn = spawnRun): string {
  const why = skipReason(env);
  if (why) return `skip: ${why}`;
  if (input?.hook_event_name !== "UserPromptSubmit" || !input.session_id) return "skip: unknown input";
  const dir = join(tidyDir(env), "sessions");
  const marker = join(dir, String(input.session_id).replace(/[^\w-]/g, "_"));
  if (existsSync(marker)) return "skip: not the first prompt";
  mkdirSync(dir, { recursive: true });
  writeFileSync(marker, new Date().toISOString() + "\n");
  spawn(SELF, {
    pane: env.HERDR_PANE_ID, tab: env.HERDR_TAB_ID, workspace: env.HERDR_WORKSPACE_ID,
    cwd: input.cwd ?? process.cwd(), prompt: String(input.prompt ?? "").slice(0, 200),
  }, env);
  return "started";
}

export interface RunInput { pane: string; tab?: string; workspace?: string; cwd: string; prompt: string }

/** The detached part. Returns the renames it made, as "pane=<label>" and so on. */
export async function run(r: RunInput, env: NodeJS.ProcessEnv = process.env, waitMs = TITLE_WAIT_MS, pollMs = 1000): Promise<string[]> {
  // Claude's title, or after waitMs the first prompt's words
  let pane = await paneGet(r.pane, env);
  const end = Date.now() + waitMs;
  while (!titleReady(pane.terminal_title_stripped) && Date.now() < end) {
    await sleep(pollMs);
    pane = await paneGet(r.pane, env);
  }
  const slug = slugify(titleReady(pane.terminal_title_stripped) ? pane.terminal_title_stripped! : r.prompt);
  if (!slug) return [];
  const cwd = pane.cwd || r.cwd;
  const done: string[] = [];
  const set = async (kind: "pane" | "tab" | "workspace", id: string, label: string) => {
    await rename(kind, id, label, env);
    done.push(`${kind}=${label}`);
  };

  if (isDefaultLabel(pane.label, cwd)) await set("pane", r.pane, slug);
  const tabId = r.tab ?? pane.tab_id;
  if (tabId) {
    const tab = await tabGet(tabId, env);
    if (isDefaultLabel(tab.label, cwd)) {
      // only the tab's first agent pane names it (or the only pane)
      let first = tab.pane_count === 1;
      if (!first) {
        const agents = (await livePanes(env) ?? []).filter((p) => p.tab_id === tabId && p.agent)
          .sort((a, b) => paneNo(a.pane_id) - paneNo(b.pane_id));
        first = agents[0]?.pane_id === r.pane;
      }
      if (first) await set("tab", tabId, slug);
    }
  }
  const wsId = r.workspace ?? pane.workspace_id;
  if (wsId) {
    const ws = await workspaceGet(wsId, env);
    // a label like "<folder>: <something>" isn't a default, so the first session wins without any state
    if (isDefaultLabel(ws.label, cwd)) await set("workspace", wsId, workspaceLabel(r.cwd, slug));
  }
  return done;
}
const paneNo = (id: string) => Number(id.split(":p")[1] ?? Infinity);

if (process.argv[1] === SELF) {
  try {
    if (process.argv.includes("--run")) {
      const input = runInput() as RunInput;
      const done = await run(input);
      log(`tidy ${input.pane}: ${done.join(", ") || "nothing to rename"}`);
    } else {
      const out = hook(await readStdin());
      if (process.env.HERDR_TIDY_DEBUG) process.stderr.write(`herdr-tidy: ${out}\n`);
    }
  } catch (e) {
    log(`tidy: ${(e as Error).message}`);
  }
  process.exit(0);
}
