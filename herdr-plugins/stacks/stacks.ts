// stacks: compose stacks on this machine, who uses them, and the ones nobody uses anymore. A complete program
// in any terminal; inside the herdr TUI it is also a side panel (herdr-plugins/UI.md, Layers).
//   node stacks.ts                       the view (herdr runs it as the "panel" pane)
//   node stacks.ts --toggle              the stacks.toggle action: open, focus or close the panel (herdr only)
//   node stacks.ts --snapshot [--width N] [--height M] [--icons unicode|nerd|ascii] [--select K] [--fixture [FILE]]
//                                        print one plain-text frame of the live state (or of a saved state
//                                        document: default test/fixtures/state.json) and exit
//   node stacks.ts <command> ... [--json]  the backend CLI: state, stop, down, keep, stop-orphans,
//                                        keep-orphans, orphans [--new], see json.ts
//   node stacks.ts --refresh             internal: the detached docker refresh state starts when its cache is old
//   node stacks.ts --job stop|down <id>  internal: the detached stop or down an action starts
//
// Environment:
//   HERDR_PLUGIN_STATE_DIR   fold state, panel registry (default ~/.local/state/herdr/plugins/stacks)
//   HERDR_PLUGIN_CONFIG_DIR  config.toml with icons and width (default ~/.config/herdr/plugins/config/stacks)
//   HERDR_STACKS_STATE_DIR   usage log, snapshot, marks, docker cache, jobs (default ~/.local/state/herdr-stacks)
//   STACKS_NOW               ISO time used as "now" for uptimes (tests)
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { act, hostOf, loadState, pathsOf, runJob, runRefresh, type StacksState } from "./app.ts";
import { refreshCache } from "./docker.ts";
import { readJson, writeJson } from "./format.ts";
import { COMMANDS, print, runJson } from "./json.ts";
import { ICON_SETS, type IconSet, loadConfig } from "./text.ts";
import { clampSel, type Effect, handleKey, initialView, parseKeys, render, scrollToSelection, stripAnsi, type View } from "./view.ts";

const args = process.argv.slice(2);
const arg = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const paths = pathsOf();
const host = hostOf();
const log = (s: string) => {
  try { mkdirSync(paths.stateDir, { recursive: true }); appendFileSync(join(paths.stateDir, "panel.log"), `${new Date().toISOString()} ${s}\n`); } catch { /* best effort */ }
};
// herdr.ts is loaded only in the herdr TUI, so no panel call to herdr happens anywhere else
const herdr = () => import("./herdr.ts");

if (args[0] === "--refresh") await runRefresh();
else if (args[0] === "--job") {
  if ((args[1] === "stop" || args[1] === "down") && args[2]) await runJob(args[1], args[2]);
  else process.exitCode = 2;
} else if (args.includes("--toggle")) {
  if (host !== "herdr") { console.error("stacks.toggle: only inside the herdr TUI; run `node stacks.ts` elsewhere"); process.exit(1); }
  const { config } = loadConfig(paths.configDir);
  try {
    await (await herdr()).toggle({ stateDir: paths.stateDir, width: config.width, widthPercent: config.widthPercent, pluginId: process.env.HERDR_PLUGIN_ID || "stacks", log });
  } catch (e) {
    log(`toggle failed: ${(e as Error).stack ?? e}`);
    console.error(`stacks.toggle: ${(e as Error).message}`);
    process.exitCode = 1;
  }
} else if (args.includes("--snapshot")) await snapshot();
else if (args.includes("--json") || COMMANDS.includes(args[0])) {
  const rest = args.filter((a) => a !== "--json");
  process.exitCode = print(await runJson(rest), args.includes("--json"), (rest.find((a) => !a.startsWith("--")) ?? "state") === "state");
} else if (args.length && !(args[0] === "--icons" && args[1] in ICON_SETS)) {
  console.error(`stacks: unknown argument: ${args[0]} (commands: ${COMMANDS.join(", ")}; or --snapshot, --toggle)`);
  process.exitCode = 2;
} else await main();

function icons() {
  const a = arg("--icons");
  if (a && !(a in ICON_SETS)) { console.error(`stacks: --icons must be one of ${Object.keys(ICON_SETS).join(", ")}`); process.exit(2); }
  return ICON_SETS[(a as IconSet | undefined) ?? loadConfig(paths.configDir).config.icons];
}
function loadFolds(): Record<string, boolean> { return readJson(paths.collapsedPath, {}); }

async function snapshot() {
  const i = args.indexOf("--fixture");
  let doc: StacksState;
  if (i >= 0) {
    const file = args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : join(import.meta.dirname, "test", "fixtures", "state.json");
    doc = JSON.parse(readFileSync(file, "utf8"));
  } else doc = await loadState();
  const cols = +(arg("--width") ?? loadConfig(paths.configDir).config.width), rows = +(arg("--height") ?? 40);
  let v = initialView(doc, { icons: icons(), canBack: host === "herdr", folds: i >= 0 ? {} : loadFolds() });
  if (arg("--select")) {
    const { buildRows, selectable } = await import("./view.ts");
    v = { ...v, sel: buildRows(v).filter(selectable)[+arg("--select")!]?.key ?? v.sel };
  }
  v = scrollToSelection(v, cols, rows);
  process.stdout.write(render(v, cols, rows).map((l) => stripAnsi(l).replace(/\u00a0/g, " ").trimEnd()).join("\n") + "\n");
}

async function main() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error("stacks: needs a terminal. Use --snapshot for a plain-text frame or `state --json` for data.");
    process.exit(1);
  }
  const ic = icons();
  // the view reads docker itself (refreshCache), so state never has to start a background refresh for it
  let v: View = initialView(await loadState(process.env, { refresh: false }), { icons: ic, canBack: host === "herdr", folds: loadFolds() });
  const out = process.stdout;
  const size = () => [Math.max(1, out.columns || 80), Math.max(1, out.rows || 24)] as const;
  let full = true;
  function draw() {
    const [cols, rows] = size();
    v = scrollToSelection(v, cols, rows);
    let buf = "\x1b[?25l";
    if (full) { buf += "\x1b[H\x1b[2J"; full = false; }
    // clear first, then write: erasing after a full-width line would eat its last cell (pending wrap)
    render(v, cols, rows).forEach((l, i) => { buf += `\x1b[${i + 1};1H\x1b[2K${l}\x1b[0m`; });
    out.write(buf);
  }
  async function reload(readDocker: boolean) {
    if (readDocker) await refreshCache();
    const doc = await loadState(process.env, { refresh: false });
    v = clampSel({ ...v, doc, now: Date.now() });
  }
  const timers: NodeJS.Timeout[] = [];
  let restored = false;
  function restore() {
    if (restored) return;
    restored = true;
    try { out.write("\x1b[0m\x1b[?25h\x1b[?1049l"); } catch { /* the terminal is gone */ }
    try { process.stdin.setRawMode(false); } catch { /* same */ }
  }
  function exit(code = 0) { for (const t of timers) clearInterval(t); restore(); process.exit(code); }

  async function run(e: Effect) {
    switch (e.type) {
      case "close":
        if (host === "herdr") { try { if (await (await herdr()).closeSelf(paths.stateDir)) return; } catch (err) { log(`close: ${(err as Error).message}`); } }
        return exit(0);
      case "back": {
        const err = await (await herdr()).focusBack(paths.stateDir);
        if (err) v.message = { text: err, error: true };
        return;
      }
      case "folds": return writeJson(paths.collapsedPath, v.folds);
      case "refresh": await reload(true); v.message = { text: "refreshed" }; return;
      case "focus":
        if (host !== "herdr") { v.message = { text: `its user is herdr pane ${e.pane}` }; return; }
        try { await (await herdr()).call("pane.focus", { pane_id: e.pane }); } catch (err) { v.message = { text: `can't go there: ${(err as Error).message}`, error: true }; }
        return;
      case "act": {
        const r = await act(e.action, e.ids);
        v = clampSel({ ...v, doc: r.state });
        v.message = { text: r.message, error: !r.ok };
        return;
      }
    }
  }

  process.on("exit", restore);
  for (const sig of ["SIGHUP", "SIGTERM", "SIGINT", "SIGQUIT"] as const) process.on(sig, () => exit(sig === "SIGINT" ? 130 : 0));
  process.on("uncaughtException", (e) => { log(`crash: ${e.stack ?? e}`); restore(); console.error(`stacks: ${e.message}`); process.exit(1); });
  process.on("unhandledRejection", (e) => { log(`crash: ${(e as Error)?.stack ?? e}`); restore(); console.error(`stacks: ${(e as Error)?.message ?? e}`); process.exit(1); });
  process.stdin.setRawMode(true);
  process.stdin.setEncoding("utf8");
  process.stdin.on("end", () => exit(0));
  out.on("error", () => exit(0));
  out.write("\x1b[?1049h");
  if (host === "herdr") herdr().then((h) => h.registerSelf(paths.stateDir)).catch((e) => log(`register: ${e.message}`));
  draw();

  let queue = Promise.resolve();
  const enqueue = (f: () => Promise<void>) => { queue = queue.then(f).catch((e) => { log(`${e.stack ?? e}`); v.message = { text: String(e.message ?? e), error: true }; }).then(draw); };
  process.stdin.on("data", (data: string) => enqueue(async () => {
    const [cols, rows] = size();
    for (const key of parseKeys(data)) {
      const r = handleKey(v, key, cols, rows);
      v = r.view;
      if (r.effect) await run(r.effect);
    }
  }));
  out.on("resize", () => { full = true; draw(); });
  // the toggle sends SIGUSR1 when it focuses an open panel: show fresh figures
  process.on("SIGUSR1", () => enqueue(() => reload(true)));
  // watch: read docker every 3 seconds, keeping a message on screen until the next key
  let busy = false;
  const tick = () => {
    if (busy) return;
    busy = true;
    const m = v.message;
    reload(true).then(() => { if (!v.message) v.message = m; draw(); }).catch((e) => log(`poll: ${e}`)).finally(() => { busy = false; });
  };
  tick();
  timers.push(setInterval(tick, 3000));
}
