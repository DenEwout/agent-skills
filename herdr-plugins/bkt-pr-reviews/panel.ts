// The PR reviews view: a standalone terminal program that works in any terminal (herdr TUI panel, an hc
// terminal in the Herdr desktop app, or a plain terminal); bin/bkt-pr-reviews opens it the right way per host.
// Modes (herdr-plugin.toml calls them with plain node):
//   node panel.ts                         the view (herdr runs it as the "panel" pane entrypoint)
//   node panel.ts --toggle                the bkt-pr-reviews.toggle action: open, focus or close the panel
//   node panel.ts --snapshot --width N --height M [--select K] [--help]
//                                         print one plain-text frame and exit
//
// The panel reads the cache and the review records the poller and sessions write; it never calls Bitbucket.
// Overrides for development and tests:
//   BKT_PR_REVIEWS_STATE    data dir (cache.json, reviews/, poller.lock)
//   BKT_PR_REVIEWS_NOW      ISO time used as "now"
//   HERDR_PLUGIN_STATE_DIR  panel registry and folds (herdr sets it)
//   HERDR_PLUGIN_CONFIG_DIR config.toml (herdr sets it)
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as backend from "./backend.ts";
import { DEMO_NOTE, isDemo } from "./config.ts";
import { dataDirOf, loadConfig, panelDirOf, paths, viewGone, viewHeartbeat, writePointer } from "./config.ts";
import { call, closeSelf, focusBack, registerSelf, toggle } from "./herdr.ts";
import { readCache } from "./poll.ts";
import { lockHolder, startDetached } from "./poller.ts";
import {
  agentStates, readReviews,
} from "./reviews.ts";
import { ICON_SETS } from "./text.ts";
import {
  animated, clampSelection, type Effect, firstPr, handleKey, initialState, parseKeys, render, scrollToSelection, type State, stripAnsi,
} from "./view.ts";

const here = dirname(fileURLToPath(import.meta.url));
const demo = isDemo(); // demo.sh: synthetic data, no poller, no sessions
const args = process.argv.slice(2);
const arg = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const fixedNow = process.env.BKT_PR_REVIEWS_NOW ? Date.parse(process.env.BKT_PR_REVIEWS_NOW) : undefined;
const nowMs = () => fixedNow ?? Date.now();
const dataDir = dataDirOf();
const P = paths(dataDir);
const panelDir = panelDirOf();
const collapsedPath = join(panelDir, "collapsed.json");
const { config: cfg, warnings } = loadConfig();
// only a pane inside the herdr TUI can hand focus back or close itself through herdr
const inHerdrPanel = process.env.HERDR_ENV === "1" && !!process.env.HERDR_PANE_ID;
const log = (s: string) => {
  try { mkdirSync(panelDir, { recursive: true }); appendFileSync(join(panelDir, "panel.log"), `${new Date().toISOString()} ${s}\n`); } catch { /* best effort */ }
};

if (args.includes("--toggle")) {
  toggle({ stateDir: panelDir, width: cfg.width, widthPercent: cfg.widthPercent, pluginId: process.env.HERDR_PLUGIN_ID || "bkt-pr-reviews", log })
    .then(() => process.exit(0))
    .catch((e) => { log(`toggle failed: ${e.stack ?? e}`); console.error(`bkt-pr-reviews.toggle: ${e.message}`); process.exit(1); });
} else main();

function loadCollapsed(): Set<string> {
  try { return new Set(JSON.parse(readFileSync(collapsedPath, "utf8"))); } catch { return new Set(); }
}
function saveCollapsed(c: Set<string>) {
  mkdirSync(panelDir, { recursive: true });
  writeFileSync(collapsedPath, JSON.stringify([...c]));
}

function main() {
  let state: State = initialState({
    cache: readCache(P.cache, cfg.workspace), collapsed: loadCollapsed(), icons: ICON_SETS[cfg.icons],
    staleDays: cfg.staleDays, now: nowMs(), canBack: inHerdrPanel,
    message: demo ? { text: DEMO_NOTE[0], fit: DEMO_NOTE } : warnings.length ? { text: warnings.join("; "), error: true } : undefined,
  });

  function reload() {
    state = clampSelection({
      ...state, cache: readCache(P.cache, cfg.workspace), reviews: readReviews(P.reviews),
      pollerPid: demo ? process.pid : lockHolder(P.lock), now: nowMs(), // demo: shown as running, none is started
    });
  }

  // ── --snapshot ────────────────────────────────────────────────────────────────────────────────
  if (args.includes("--snapshot")) {
    const cols = +(arg("--width") ?? cfg.width), rows = +(arg("--height") ?? 40);
    reload();
    state.sel = arg("--select") ? +arg("--select")! : firstPr(state);
    if (args.includes("--help")) state.help = true;
    state = scrollToSelection(clampSelection(state), cols, rows);
    process.stdout.write(render(state, cols, rows).lines.map((l) => stripAnsi(l).trimEnd()).join("\n") + "\n");
    process.exit(0);
  }

  // ── terminal ──────────────────────────────────────────────────────────────────────────────────
  const out = process.stdout;
  const size = () => [out.columns || cfg.width, out.rows || 24] as const;
  let lastFrame: ReturnType<typeof render> | undefined;
  function draw() {
    const [cols, rows] = size();
    const f = render(state, cols, rows);
    lastFrame = f;
    let buf = "\x1b[?25l\x1b[H";
    // the frame fills every row; no erase-below after the last line (it ate the last cell in some terminals)
    f.lines.forEach((l, i) => { buf += `\x1b[${i + 1};1H\x1b[2K${l}\x1b[0m`; });
    out.write(buf);
  }
  /** A resize redraws from a clean screen for the new size, with the selection in view (UI.md, Sizes). */
  function onResize() {
    const [cols, rows] = size();
    state = scrollToSelection(state, cols, rows);
    out.write("\x1b[2J");
    draw();
  }
  const watchers: FSWatcher[] = [];
  const timers: NodeJS.Timeout[] = [];
  function exit(code = 0) {
    viewGone(dataDir);
    for (const w of watchers) w.close();
    for (const t of timers) clearInterval(t);
    out.write("\x1b[?25h\x1b[?1049l");
    if (process.stdin.isTTY) process.stdin.setRawMode(false);
    process.exit(code);
  }
  const ctx = backend.context({ cfg, dataDir, log, now: nowMs });
  const say = (text: string, error = false) => { state.message = { text, error }; };

  /**
   * Hosts may ignore OSC 8 and OSC 52 (UI.md, Hosts), so the URL is always printed as text in the footer.
   * As extras: it is an OSC 8 link, it is copied with OSC 52 (herdr forwards the clipboard to its client),
   * and in the herdr TUI the panel asks herdr to activate the link cell, which is what a click does.
   */
  async function openUrl(url: string, what: string) {
    state.message = { text: `${what}: ${url}`, link: url };
    out.write(`\x1b]52;c;${Buffer.from(url).toString("base64")}\x07`);
    draw();
    const at = lastFrame?.linkAt;
    if (!at || !inHerdrPanel) return;
    try {
      await call("pane.link.activate", { pane_id: process.env.HERDR_PANE_ID, viewport_row: at[0], col: at[1] + 1 });
    } catch (e) { log(`link.activate: ${(e as Error).message}`); }
  }

  /** Runs a command in this terminal (hc attach), then takes the screen back. */
  function runInPlace(argv: string[]) {
    out.write("\x1b[?25h\x1b[?1049l");
    process.stdin.setRawMode(false);
    process.stdin.pause();
    const r = spawnSync(argv[0], argv.slice(1), { stdio: "inherit" });
    process.stdin.setRawMode(true);
    process.stdin.resume();
    out.write("\x1b[?1049h");
    if (r.error) say(`${argv.join(" ")}: ${r.error.message}`, true);
  }

  async function run(e: Effect) {
    switch (e.type) {
      case "close":
        if (inHerdrPanel) try { if (await closeSelf(panelDir)) return; } catch (err) { log(`close: ${(err as Error).message}`); }
        return exit(0);
      case "back": {
        if (!inHerdrPanel) return;
        const err = await focusBack(panelDir);
        if (err) say(err, true);
        return;
      }
      case "collapsed": return saveCollapsed(state.collapsed);
      case "refresh": return say(`${state.icons.running} ${backend.refresh(ctx).message}`);
      case "queue": {
        const r = backend.queue(ctx, state, e.keys);
        reload();
        return say(r.message, !r.ok);
      }
      case "enter": {
        const r = await backend.enter(ctx, state, e.key);
        if (r.attach) { runInPlace(r.attach); reload(); return; }
        reload();
        if (r.message.startsWith("focused")) return;
        return say(r.message, !r.ok);
      }
      case "open": return openUrl(e.url, e.what);
      case "cleanup": {
        say(`${state.icons.running} cleaning up`);
        draw();
        const r = await backend.cleanup(ctx, state, e.key);
        reload();
        return say(r.message, !r.ok);
      }
    }
  }

  async function refreshAgents() {
    const live = Object.values(state.reviews).filter((r) => r.session);
    state.agents = live.length ? await agentStates(live) : {};
  }

  if (!process.stdin.isTTY) {
    console.error("bkt-pr-reviews: needs a terminal (herdr opens it as a pane). Use --snapshot for a plain-text frame.");
    process.exit(1);
  }
  process.stdin.setRawMode(true);
  process.stdin.setEncoding("utf8");
  out.write("\x1b[?1049h");
  if (inHerdrPanel) registerSelf(panelDir);
  viewHeartbeat(dataDir);
  writePointer(dataDir, here);
  // the spec's fallback for a missed startup hook: opening the panel starts the poller
  if (!demo && !lockHolder(P.lock)) { const r = startDetached(); log(`started poller from the panel (pid ${r.pid})`); }
  reload();
  state.sel = firstPr(state);
  draw();
  refreshAgents().then(draw, () => {});

  let soonTimer: NodeJS.Timeout | undefined;
  const soon = () => { clearTimeout(soonTimer); soonTimer = setTimeout(() => { reload(); draw(); }, 100); };
  mkdirSync(P.reviews, { recursive: true });
  for (const d of [dataDir, P.reviews]) try { watchers.push(watch(d, soon)); } catch { /* polled below */ }

  let queueP = Promise.resolve();
  process.stdin.on("data", (data: string) => {
    queueP = queueP.then(async () => {
      const [cols, rows] = size();
      for (const key of parseKeys(data)) {
        const r = handleKey(state, key, cols, rows);
        state = r.state;
        if (r.effect) await run(r.effect);
        state = scrollToSelection(state, cols, rows);
      }
      draw();
    }).catch((e) => { log(`key: ${e.stack ?? e}`); say(String(e.message ?? e), true); draw(); });
  });
  out.on("resize", onResize);
  process.on("SIGUSR1", () => { reload(); draw(); }); // the toggle focused the panel
  process.on("SIGHUP", () => exit(0));
  process.on("SIGINT", () => exit(0));
  process.on("SIGTERM", () => exit(0));
  // agent states come from herdr, not from files: poll them; also keeps "polled 3min ago" current
  timers.push(setInterval(() => { reload(); refreshAgents().catch(() => {}).finally(draw); }, 3000));
  timers.push(setInterval(() => viewHeartbeat(dataDir), 60_000));
  // running reviews spin and count their seconds; nothing is drawn when nothing runs
  timers.push(setInterval(() => { if (state.help || !animated(state)) return; state = { ...state, tick: (state.tick ?? 0) + 1, now: nowMs() }; draw(); }, 150));
}
