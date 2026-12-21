// Journal view: the daily note of the scope you're in, with an input box that forwards to /journal. It is a
// complete program in any terminal; inside the herdr TUI it is also a side panel (herdr-plugins/UI.md, Hosts).
//   journal.ts                          the view (herdr runs it as the "panel" pane)
//   journal.ts --toggle                 the journal.toggle action: open, focus or close the panel (herdr only)
//   journal.ts --snapshot [--width N] [--height M] [--icons unicode|nerd|ascii] [--focus note] [--select K]
//              [--day YYYY-MM-DD]       print one plain-text frame and exit
//   journal.ts <command> ... [--json]   state and actions for other front ends (state, confirm, adjust,
//                                       confirm-day, check, add), see json.ts
//
// Environment:
//   AUTO_JOURNAL_CWD        folder that picks the scope (default: herdr's workspace, else the cwd)
//   AUTO_JOURNAL_NOW        ISO time used as "now"
//   AUTO_JOURNAL_CLAUDE     claude binary for the input box
//   HERDR_PLUGIN_STATE_DIR  fold state, input runs, panel registry (default ~/.local/state/herdr/plugins/journal)
//   HERDR_PLUGIN_CONFIG_DIR config.toml with icons and width (default ~/.config/herdr/plugins/config/journal)
//   HOME                    format.ts derives the scopes config and activity log paths from it
import { appendFileSync, existsSync, mkdirSync, watch, type FSWatcher } from "node:fs";
import { basename, dirname, join } from "node:path";
import { activityPath, dayOf, expand } from "./format.ts";
import { forgetRun, loadCollapsed, saveCollapsed, savePicked } from "./model.ts";
import { ICON_SETS, type IconSet, loadConfig } from "./text.ts";
import {
  clampSelection, type Effect, handleKey, parseKeys, render, scrollToSelection, type State, stripAnsi,
} from "./view.ts";
import { actions, type ActionResult, hostOf, nowMs, openState, pathsOf, reload as reloadState, takeDone } from "./app.ts";
import { COMMANDS, runJson } from "./json.ts";

const args = process.argv.slice(2);
const arg = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const paths = pathsOf();
const { stateDir, runsDir, collapsedPath } = paths;
const host = hostOf();
const log = (s: string) => {
  try { mkdirSync(stateDir, { recursive: true }); appendFileSync(join(stateDir, "panel.log"), `${new Date().toISOString()} ${s}\n`); } catch { /* best effort */ }
};
// herdr.ts is loaded only in the herdr TUI, so no herdr call can happen anywhere else
const herdr = () => import("./herdr.ts");

if (args.includes("--toggle")) {
  if (host !== "herdr") { console.error("journal.toggle: only inside the herdr TUI; run journal.ts elsewhere"); process.exit(1); }
  const { config } = loadConfig(paths.configDir);
  herdr().then((h) => h.toggle({ stateDir, width: config.width, widthPercent: config.widthPercent, pluginId: process.env.HERDR_PLUGIN_ID || "journal", log }))
    .then(() => process.exit(0))
    .catch((e) => { log(`toggle failed: ${e.stack ?? e}`); console.error(`journal.toggle: ${e.message}`); process.exit(1); });
} else if (args.includes("--json") || COMMANDS.includes(args[0])) {
  // the CLI (json.ts): `journal.ts state --json`, `journal.ts confirm <id> --json`, ...
  const json = args.includes("--json");
  const rest = args.filter((a) => a !== "--json");
  const r = runJson(rest, paths);
  const o = r.out as { message?: string; state?: unknown };
  const isState = (rest.find((a) => !a.startsWith("--")) ?? "state") === "state";
  if (json) process.stdout.write(JSON.stringify(r.out) + "\n");
  else if (isState && r.code === 0) process.stdout.write(JSON.stringify(r.out, null, 2) + "\n");
  else (r.code === 0 ? process.stdout : process.stderr).write(`${o.message}\n`);
  process.exitCode = r.code;
} else main();

function main() {
  const iconsArg = arg("--icons");
  if (iconsArg && !(iconsArg in ICON_SETS)) { console.error(`journal: --icons must be one of ${Object.keys(ICON_SETS).join(", ")}`); process.exit(2); }
  const opened = openState({ day: arg("--day"), icons: iconsArg as IconSet | undefined, paths });
  let state: State = { ...opened.state, canBack: host === "herdr" };
  if (opened.warnings.length) state.message = { text: opened.warnings.join("; "), error: true };

  function reload() {
    const t = takeDone(reloadState(state, paths), paths);
    state = t.state;
    for (const r of t.logged) state.message = { text: `${state.icons.ok} logged: ${r.text}` };
  }

  // ── --snapshot ──────────────────────────────────────────────────────────────────────────────
  if (args.includes("--snapshot")) {
    const cols = +(arg("--width") ?? loadConfig(paths.configDir).config.width), rows = +(arg("--height") ?? 40);
    if (arg("--focus") === "note") state.focus = "note";
    if (arg("--select")) state.sel = +arg("--select")!;
    state = scrollToSelection(clampSelection(state), cols, rows);
    process.stdout.write(render(state, cols, rows).lines.map((l) => stripAnsi(l).replace(/\u00a0/g, " ").trimEnd()).join("\n") + "\n");
    process.exit(0);
  }

  // ── terminal ────────────────────────────────────────────────────────────────────────────────
  // Conservative on purpose (it runs in terminals we don't know): alternate screen, bracketed paste, 16
  // colours, plain CSI. No mouse, no kitty keyboard protocol, no focus events.
  const out = process.stdout;
  const size = () => [Math.max(1, out.columns || 80), Math.max(1, out.rows || 24)] as const;
  let full = true; // next draw clears the whole screen first (start, resize)
  function draw() {
    const [cols, rows] = size();
    const f = render(state, cols, rows);
    let buf = "\x1b[?25l";
    if (full) { buf += "\x1b[H\x1b[2J"; full = false; }
    // clear first, then write: erasing after a full-width line would eat its last cell (pending wrap)
    f.lines.forEach((l, i) => { buf += `\x1b[${i + 1};1H\x1b[2K${l}\x1b[0m`; });
    // no erase-below here: after a full-width last line the cursor sits in the pending-wrap cell, and an erase
    // from there eats that line's last character. render() always returns exactly `rows` lines anyway.
    if (f.cursor) buf += `\x1b[${f.cursor[0]};${f.cursor[1]}H\x1b[?25h`;
    out.write(buf);
  }
  const watchers: FSWatcher[] = [];
  const timers: NodeJS.Timeout[] = [];
  let restored = false;
  /** Puts the terminal back: main screen, cursor shown, paste mode and raw mode off. Safe to call twice. */
  function restore() {
    if (restored) return;
    restored = true;
    try { out.write("\x1b[0m\x1b[?2004l\x1b[?25h\x1b[?1049l"); } catch { /* the terminal is gone */ }
    try { if (process.stdin.isTTY) process.stdin.setRawMode(false); } catch { /* same */ }
  }
  function exit(code = 0) {
    for (const w of watchers) w.close();
    for (const t of timers) clearInterval(t);
    restore();
    process.exit(code);
  }
  const keepMessage = (f: () => void) => { const m = state.message; f(); if (!state.message) state.message = m; };
  const apply = (r: ActionResult) => {
    state = { ...takeDone(r.state, paths).state, focus: state.focus, sel: state.sel, scroll: state.scroll, input: state.input, cursor: state.cursor };
    state = clampSelection(state);
    state.message = { text: r.message, error: !r.ok };
  };

  async function run(e: Effect) {
    switch (e.type) {
      case "close":
        if (host === "herdr") {
          try { if (await (await herdr()).closeSelf(stateDir)) return; } catch (err) { log(`close: ${(err as Error).message}`); }
        }
        return exit(0); // outside herdr, or close failed: just end
      case "back": {
        if (host !== "herdr") return; // nothing to go back to: esc does nothing (and isn't offered)
        const err = await (await herdr()).focusBack(stateDir);
        if (err) state.message = { text: err, error: true };
        return;
      }
      case "pickScope":
        state.scope = state.scopes[e.index];
        try { savePicked(paths.pickedPath, state.cwd, state.scope.scope); } catch (err) { log(`picked: ${(err as Error).message}`); }
        state.collapsed = loadCollapsed(collapsedPath, state.scope.scope);
        reload();
        return watchAll();
      case "collapsed": return saveCollapsed(collapsedPath, state.scope!.scope, state.collapsed);
      case "day": reload(); return watchAll();
      case "submit": {
        const r = actions.add(state, paths, e.text);
        if (!r.ok) { state.message = { text: r.message, error: true }; return; }
        return keepMessage(reload);
      }
      case "recall": {
        const failed = state.runs.filter((r) => r.status === "failed").at(-1);
        if (!failed) return;
        forgetRun(runsDir, failed.id);
        state.runs = state.runs.filter((r) => r.id !== failed.id);
        state.input = failed.text;
        state.cursor = [...failed.text].length;
        return;
      }
      case "confirm": return apply(actions.confirm(state, paths, e));
      case "adjust": return apply(actions.adjust(state, paths, e, e.slots));
      case "confirmDay": return apply(actions.confirmDay(state, paths));
      case "check": return apply(actions.check(state, paths, e.task));
      case "refresh": reload(); state.message = { text: "refreshed" }; return watchAll();
    }
  }

  // watch folders, not files: the journaler and Obsidian replace files, which breaks a file watch
  let soonTimer: NodeJS.Timeout | undefined;
  const soon = () => { clearTimeout(soonTimer); soonTimer = setTimeout(() => { keepMessage(reload); draw(); }, 80); };
  function watchDir(dir: string, match?: (f: string) => boolean) {
    if (!existsSync(dir)) return;
    try { watchers.push(watch(dir, (_ev, f) => { if (!match || !f || match(String(f))) soon(); })); } catch { /* polled */ }
  }
  function watchAll() {
    for (const w of watchers.splice(0)) w.close();
    const s = state.scope;
    if (!s) return;
    watchDir(join(expand(s.vault), s.journalDir), (f) => f.endsWith(".md"));
    const act = activityPath(s.scope, state.day);
    watchDir(dirname(act), (f) => f === basename(act));
    watchDir(runsDir);
  }

  if (!process.stdin.isTTY || !out.isTTY) {
    console.error("journal: needs a terminal. Use --snapshot for a plain-text frame or --json for data.");
    process.exit(1);
  }
  // every way out restores the terminal: normal exit, signals (a closing terminal sends SIGHUP), and crashes
  process.on("exit", restore);
  for (const sig of ["SIGHUP", "SIGTERM", "SIGINT", "SIGQUIT"] as const) process.on(sig, () => exit(sig === "SIGINT" ? 130 : 0));
  process.on("uncaughtException", (e) => { log(`crash: ${e.stack ?? e}`); restore(); console.error(`journal: ${e.message}`); process.exit(1); });
  process.on("unhandledRejection", (e) => { log(`crash: ${(e as Error)?.stack ?? e}`); restore(); console.error(`journal: ${(e as Error)?.message ?? e}`); process.exit(1); });
  process.stdin.setRawMode(true);
  process.stdin.setEncoding("utf8");
  process.stdin.on("end", () => exit(0)); // the terminal went away
  out.on("error", () => exit(0));
  out.write("\x1b[?1049h\x1b[?2004h\x1b[?1000l\x1b[?1006l");
  if (host === "herdr") herdr().then((h) => h.registerSelf(stateDir)).catch((e) => log(`register: ${e.message}`));
  mkdirSync(runsDir, { recursive: true });
  reload();
  watchAll();
  draw();

  let queue = Promise.resolve();
  process.stdin.on("data", (data: string) => {
    queue = queue.then(async () => {
      const [cols, rows] = size();
      for (const key of parseKeys(data)) {
        const r = handleKey(state, key, cols, rows);
        state = r.state;
        if (r.effect) await run(r.effect);
        if (state.focus === "note") state = scrollToSelection(state, cols, rows);
      }
      draw();
    }).catch((e) => { log(`key: ${e.stack ?? e}`); state.message = { text: String(e.message ?? e), error: true }; draw(); });
  });
  // SIGWINCH: redraw from a clean screen, so nothing of the old size is left behind
  out.on("resize", () => { full = true; if (state.focus === "note") { const [c, r] = size(); state = scrollToSelection(state, c, r); } draw(); });
  // the toggle sends SIGUSR1 when it focuses an open panel: put the cursor in the input box
  process.on("SIGUSR1", () => { state = { ...state, focus: "input", help: false }; draw(); });

  let lastToday = state.today;
  timers.push(setInterval(() => {
    const today = dayOf(new Date(nowMs()));
    if (today !== lastToday) {
      // past midnight: follow along if we were on today
      if (state.day === lastToday) state.day = today;
      lastToday = today;
      keepMessage(reload);
      watchAll();
    } else if (state.runs.length) keepMessage(reload);
    else state.now = nowMs();
    draw();
  }, 1000));
  timers.push(setInterval(() => { keepMessage(reload); draw(); }, 15000));
}
