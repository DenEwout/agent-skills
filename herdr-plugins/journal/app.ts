// The journal session shared by every front end: the terminal view (journal.ts), the JSON CLI (json.ts, for
// programs that call the journal without a terminal) and --snapshot. Paths, host detection, loading a day, and the actions that
// write the note all live here, so each front end only draws and maps input.
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { activityPath, CONFIG_PATH, dayOf, expand, loadScopes, notePath, type Scope, scopeForCwd } from "./format.ts";
import {
  adjustEntry, checkTodo, confirmDay, confirmEntry, type EditResult, forgetRun, loadCollapsed, loadPicked, loadRuns, readActivity,
  type Run, scanTodos, startRun, unaccountedGaps, writeIfUnchanged,
} from "./model.ts";
import { ICON_SETS, type IconSet, loadConfig } from "./text.ts";
import { clampSelection, initialState, type Row, type State, type TaskRef } from "./view.ts";

// ── host and paths ──────────────────────────────────────────────────────────────────────────────
/** herdr: the herdr TUI (panes, actions). plain: any other terminal, or no terminal at all. */
export type Host = "herdr" | "plain";
export function hostOf(env = process.env): Host {
  if (env.HERDR_ENV === "1" && env.HERDR_SOCKET_PATH) return "herdr";
  return "plain";
}

/**
 * State and config dirs. herdr sets HERDR_PLUGIN_STATE_DIR and HERDR_PLUGIN_CONFIG_DIR for its panes and
 * actions; everywhere else (a plain terminal, the CLI called by another program) we use herdr's own paths for
 * this plugin, so every host reads one config.toml and sees the same input runs and folds.
 */
export function pathsOf(env = process.env) {
  const home = env.HOME || homedir();
  const id = env.HERDR_PLUGIN_ID || "journal";
  const stateDir = env.HERDR_PLUGIN_STATE_DIR || join(env.XDG_STATE_HOME || join(home, ".local", "state"), "herdr", "plugins", id);
  const configDir = env.HERDR_PLUGIN_CONFIG_DIR || join(env.XDG_CONFIG_HOME || join(home, ".config"), "herdr", "plugins", "config", id);
  return { stateDir, configDir, runsDir: join(stateDir, "runs"), collapsedPath: join(stateDir, "collapsed.json"), pickedPath: join(stateDir, "picked.json") };
}
export type Paths = ReturnType<typeof pathsOf>;

const fixedNow = process.env.AUTO_JOURNAL_NOW ? new Date(process.env.AUTO_JOURNAL_NOW).getTime() : undefined;
export const nowMs = () => fixedNow ?? Date.now();

/**
 * Folder that picks the scope: AUTO_JOURNAL_CWD, else herdr's workspace (a plugin pane's own cwd is the plugin
 * dir), else where we were started.
 */
export function contextCwd(env = process.env): string {
  if (env.AUTO_JOURNAL_CWD) return env.AUTO_JOURNAL_CWD;
  try {
    const c = JSON.parse(env.HERDR_PLUGIN_CONTEXT_JSON ?? "{}");
    return c.workspace_cwd || c.worktree?.path || c.focused_pane_cwd || process.cwd();
  } catch { return process.cwd(); }
}

// ── loading ─────────────────────────────────────────────────────────────────────────────────────
export interface OpenOptions { cwd?: string; scope?: string; day?: string; icons?: IconSet; paths: Paths }
/** A fresh state for a folder (or an explicit scope id) and day, loaded from disk. */
export function openState(o: OpenOptions): { state: State; warnings: string[] } {
  const { config, warnings } = loadConfig(o.paths.configDir);
  let scopes: Scope[] = [];
  let scopesError: string | undefined;
  try {
    scopes = loadScopes();
    if (!existsSync(CONFIG_PATH)) scopesError = `no scopes configured: create ${CONFIG_PATH.replace(process.env.HOME ?? "~", "~")}`;
  } catch (e) { scopesError = `can't read scopes.json: ${(e as Error).message}`; }
  const cwd = o.cwd ?? contextCwd();
  const today = dayOf(new Date(nowMs()));
  let scope = o.scope ? scopes.find((s) => s.scope === o.scope) : scopeForCwd(cwd, scopes);
  if (o.scope && !scope) warnings.push(`unknown scope: ${o.scope}`);
  // a folder outside every scope: the scope picked there last time (a scope since removed asks again)
  if (!o.scope && !scope) { const id = loadPicked(o.paths.pickedPath, cwd); scope = scopes.find((s) => s.scope === id); }
  let state = initialState({
    cwd, today, day: o.day ?? today, scopes, scopesError, scope, now: nowMs(), icons: ICON_SETS[o.icons ?? config.icons],
  });
  if (scope) state.collapsed = loadCollapsed(o.paths.collapsedPath, scope.scope);
  return { state: reload(state, o.paths), warnings };
}

/** Rereads the viewed day: note, todos, activity gaps and input runs. Keeps everything else. */
export function reload(state: State, paths: Paths): State {
  const today = dayOf(new Date(nowMs()));
  const s = state.scope;
  const next: State = { ...state, today, now: nowMs(), runs: loadRuns(paths.runsDir) };
  if (s) {
    const path = notePath(s, next.day);
    next.md = existsSync(path) ? readFileSync(path, "utf8") : undefined;
    next.todos = scanTodos(join(expand(s.vault), s.journalDir));
    const act = activityPath(s.scope, next.day);
    next.hasActivity = existsSync(act);
    next.gaps = unaccountedGaps(readActivity(act), next.md ?? "", next.day);
  }
  return clampSelection(next);
}

/** Finished input runs are reported once, then forgotten. Returns the texts that were logged. */
export function takeDone(state: State, paths: Paths): { state: State; logged: Run[] } {
  const logged = state.runs.filter((r) => r.status === "done");
  for (const r of logged) forgetRun(paths.runsDir, r.id);
  return { state: { ...state, runs: state.runs.filter((r) => r.status !== "done") }, logged };
}

// ── actions ─────────────────────────────────────────────────────────────────────────────────────
export interface ActionResult { ok: boolean; message: string; state: State; run?: Run }

/** Applies an edit to a file only if nobody changed it meanwhile, then reloads. */
export function edit(state: State, paths: Paths, path: string, f: (md: string) => EditResult): ActionResult {
  const before = existsSync(path) ? readFileSync(path, "utf8") : undefined;
  if (before === undefined) return { ok: false, message: "that note no longer exists", state };
  const r = f(before);
  let res: { ok: boolean; message: string };
  if ("error" in r) res = { ok: false, message: r.error };
  else if (!writeIfUnchanged(path, before, r.md)) res = { ok: false, message: "the note changed while editing: try again" };
  else res = { ok: true, message: r.message };
  return { ...res, state: reload(state, paths) };
}

const noteOf = (s: State) => (s.scope ? notePath(s.scope, s.day) : "");
export const actions = {
  confirm: (s: State, p: Paths, r: { line: number; raw: string }) => edit(s, p, noteOf(s), (md) => confirmEntry(md, r.line, r.raw)),
  adjust: (s: State, p: Paths, r: { line: number; raw: string }, slots: 1 | -1) =>
    edit(s, p, noteOf(s), (md) => adjustEntry(md, r.line, r.raw, slots)),
  confirmDay: (s: State, p: Paths) => edit(s, p, noteOf(s), confirmDay),
  check: (s: State, p: Paths, t: TaskRef) => edit(s, p, t.file ?? noteOf(s), (md) => checkTodo(md, t.line, t.raw, s.today)),
  /** Starts the detached /journal run for a line of input. It always logs to today, whatever day is shown. */
  add(s: State, p: Paths, text: string): ActionResult {
    if (!s.scope) return { ok: false, message: "no scope: pick one first", state: s };
    if (!text.trim()) return { ok: false, message: "nothing to send", state: s };
    const run = startRun({ runsDir: p.runsDir, scope: s.scope.scope, text: text.trim(), cwd: expand(s.scope.vault), now: nowMs(), bin: claudeBin() });
    return { ok: true, message: "sent", state: reload(s, p), run };
  },
};

/**
 * The claude to run for the input box: AUTO_JOURNAL_CLAUDE, else claude on PATH, else the native installer's
 * ~/.local/bin/claude. The last one matters when another program calls the CLI with a bare PATH.
 */
export function claudeBin(env = process.env): string {
  if (env.AUTO_JOURNAL_CLAUDE) return env.AUTO_JOURNAL_CLAUDE;
  for (const dir of (env.PATH ?? "").split(":").filter(Boolean)) if (isExec(join(dir, "claude"))) return "claude";
  const local = join(env.HOME || homedir(), ".local", "bin", "claude");
  return isExec(local) ? local : "claude";
}
function isExec(p: string) { try { accessSync(p, constants.X_OK); return true; } catch { return false; } }

/** What a row's main action is, or why there is none. Shared by the footer and the CLI. */
export function canConfirm(r: Row | undefined): string | undefined {
  if (r?.kind !== "entry") return "not a time entry";
  if (!r.estimated) return "already confirmed";
}
export function canCheck(r: Row | undefined): string | undefined {
  if (r?.kind !== "task" && r?.kind !== "todo") return "not a task";
  if (r.done) return "already done";
  if (!r.task) return "not a task";
}
