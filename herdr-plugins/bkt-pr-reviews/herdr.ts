// herdr side of the panel: a socket client, the per-tab panel registry and the toggle action.
// Built on what herdr 0.9.1 offers: plugin.pane.open (split right of or below a target pane, optional focus),
// plugin.pane.focus / plugin.pane.close (plugin panes only), pane.focus (any pane, socket only), pane.get,
// pane.layout and layout.set_split_ratio. Requests are newline-delimited JSON over HERDR_SOCKET_PATH.
//
// Shared right column (herdr-plugins/UI.md, Surface). herdr 0.9.1 doesn't say which plugin owns a pane
// (PaneInfo has no plugin fields), so every plugin with a panel keeps one shared file per tab:
//
//   ~/.local/state/herdr-panels/<tab id>.json     e.g. ~/.local/state/herdr-panels/w1:t1.json
//   { "panels": [ { "plugin": "journal", "pane": "w1:p3", "opened": "2026-12-20T21:40:00.000Z" } ] }
//
// - On open: add your entry. On close (toggle, q, ctrl+c): remove it. One entry per plugin per tab.
// - Readers trust nothing: an entry counts only if pane.get says the pane exists and is in that tab.
// - To open: if a live entry of another plugin exists, split the bottom-most such pane down (no resize);
//   otherwise split the rightmost pane right and set the width.
// - Write through a temp file and rename. Copy this file's shared-registry functions as they are.
import { createConnection } from "node:net";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

// ── socket ──────────────────────────────────────────────────────────────────────────────────────
export class HerdrError extends Error {
  code: string;
  constructor(code: string, message: string) { super(message); this.code = code; }
}
let seq = 0;
export function call(method: string, params: object, socket = process.env.HERDR_SOCKET_PATH, timeoutMs = 4000): Promise<any> {
  return new Promise((resolve, reject) => {
    if (!socket) return reject(new HerdrError("no_socket", "not running inside herdr"));
    const c = createConnection(socket);
    let buf = "";
    const timer = setTimeout(() => { c.destroy(); reject(new HerdrError("timeout", `${method} timed out`)); }, timeoutMs);
    c.on("connect", () => c.write(JSON.stringify({ id: `bkt-pr-reviews:${process.pid}:${++seq}`, method, params }) + "\n"));
    c.on("data", (d) => {
      buf += d.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      clearTimeout(timer);
      c.end();
      try {
        const r = JSON.parse(buf.slice(0, nl));
        if (r.error) reject(new HerdrError(r.error.code ?? "error", r.error.message ?? JSON.stringify(r.error)));
        else resolve(r.result);
      } catch (e) { reject(e); }
    });
    c.on("error", (e) => { clearTimeout(timer); reject(e); });
  });
}

// ── registry: <state>/panels.json, { [tab_id]: { pane, prev?, pid? } } ───────────────────────────
export interface Panel { pane: string; prev?: string; pid?: number }
export type Registry = Record<string, Panel>;
export function readRegistry(path: string): Registry {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return {}; }
}
export function updateRegistry(path: string, f: (r: Registry) => void) {
  const r = readRegistry(path);
  f(r);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(r, null, 2));
  renameSync(tmp, path);
}
export const registryPath = (stateDir: string) => join(stateDir, "panels.json");

// ── shared registry: ~/.local/state/herdr-panels/<tab id>.json (format at the top) ──────────────
export interface SharedPanel { plugin: string; pane: string; opened: string }
export const sharedPath = (tab: string, home = homedir()) => join(home, ".local", "state", "herdr-panels", `${tab}.json`);
export function readShared(path: string): SharedPanel[] {
  try { return JSON.parse(readFileSync(path, "utf8")).panels ?? []; } catch { return []; }
}
export function writeShared(path: string, f: (p: SharedPanel[]) => SharedPanel[]) {
  const panels = f(readShared(path));
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ panels }, null, 2));
  renameSync(tmp, path);
}
/** Panels of other plugins that still exist in the tab. */
async function livePeers(tab: string, plugin: string): Promise<SharedPanel[]> {
  // asked at once: a herdr call can take a 100 ms server tick, and these don't depend on each other
  const peers = readShared(sharedPath(tab)).filter((p) => p.plugin !== plugin);
  const live = await Promise.all(peers.map((p) =>
    call("pane.get", { pane_id: p.pane }).then((r) => r.pane?.tab_id === tab, () => false /* stale */)));
  return peers.filter((_, k) => live[k]);
}
/** Below the other panels: the bottom-most peer pane. */
export function peerTarget(l: Layout, peers: string[]): string | undefined {
  return l.panes.filter((p) => peers.includes(p.pane_id)).sort((a, b) => b.rect.y - a.rect.y)[0]?.pane_id;
}

// ── layout helpers (pure) ───────────────────────────────────────────────────────────────────────
export interface Rect { x: number; y: number; width: number; height: number }
export interface Layout { zoomed?: boolean; area?: Rect; panes: { pane_id: string; rect: Rect; focused?: boolean }[]; splits: { id: string; direction: string; ratio: number; rect: Rect }[] }

/**
 * The pane to split so the panel lands on the right edge of the tab: the rightmost pane, the tallest one
 * when several touch the right edge. With a single column of panes on the right this gives a full-height
 * panel; with a stacked right column the panel sits beside the tallest of them (0.9.1 can only split a pane).
 */
export function pickTarget(l: Layout, exclude?: string): string | undefined {
  const panes = l.panes.filter((p) => p.pane_id !== exclude);
  const right = Math.max(...panes.map((p) => p.rect.x + p.rect.width));
  return panes
    .filter((p) => p.rect.x + p.rect.width === right)
    .sort((a, b) => b.rect.height - a.rect.height || a.rect.y - b.rect.y)[0]?.pane_id;
}

/** Columns the other panes need next to a panel. A tab narrower than panel + this gets the panel zoomed. */
export const MIN_MAIN_COLS = 40;
/** Width of the tab: its area, else the extent of its panes. */
export function tabWidth(l: Layout): number {
  if (l.area?.width) return l.area.width;
  if (!l.panes.length) return 0;
  return Math.max(...l.panes.map((p) => p.rect.x + p.rect.width)) - Math.min(...l.panes.map((p) => p.rect.x));
}
/** The panel's width in columns: `percent` of the tab when given (`width = "33%"` in config.toml), else `width`. */
export const colsFor = (l: Layout, width: number, percent?: number) => (percent ? Math.round(tabWidth(l) * percent / 100) : width);
/** A side panel of `width` columns leaves the rest of the tab usable. Otherwise (phone, small window) it opens zoomed. */
export const fitsBeside = (l: Layout, width: number) => tabWidth(l) >= width + MIN_MAIN_COLS;
async function zoom(pane: string, on: boolean, log: (s: string) => void) {
  try { await call("pane.zoom", { pane_id: pane, mode: on ? "on" : "off" }); } catch (e) { log(`zoom ${on}: ${(e as Error).message}`); }
}

/** `split_3_10` → [true, false]; `split_0_root` → []. */
export function splitPath(id: string): boolean[] {
  const tail = id.slice(id.lastIndexOf("_") + 1);
  return tail === "root" ? [] : [...tail].map((c) => c === "1");
}

/** The split that put the panel on its right: horizontal, same right edge, same rows, smallest. */
export function panelSplit(l: Layout, pane: string) {
  const p = l.panes.find((x) => x.pane_id === pane)?.rect;
  if (!p) return undefined;
  return l.splits
    .filter((s) => s.direction === "right" && s.rect.x + s.rect.width === p.x + p.width && s.rect.x < p.x &&
      s.rect.y === p.y && s.rect.height === p.height)
    .sort((a, b) => a.rect.width - b.rect.width)[0];
}

/** Ratio for the split so its second child is `width` columns, given the panel's current width. */
export function ratioFor(split: { ratio: number; rect: Rect }, current: number, width: number): number {
  const r = split.ratio + (current - width) / split.rect.width;
  return Math.min(0.9, Math.max(0.1, r));
}

// ── toggle decision (pure) ──────────────────────────────────────────────────────────────────────
export type ToggleStep = { do: "open" } | { do: "focus"; pane: string } | { do: "close"; pane: string; prev?: string };
/** `alive`: the registered pane still exists in this tab. */
export function decide(reg: Registry, tab: string, focused: string | undefined, alive: boolean): ToggleStep {
  const p = reg[tab];
  if (!p || !alive) return { do: "open" };
  if (focused === p.pane) return { do: "close", pane: p.pane, prev: p.prev };
  return { do: "focus", pane: p.pane };
}

// ── toggle (I/O) ────────────────────────────────────────────────────────────────────────────────
interface Ctx { tab_id?: string; focused_pane_id?: string; workspace_cwd?: string; workspace_id?: string }
export async function toggle(o: { stateDir: string; width: number; widthPercent?: number; pluginId: string; log: (s: string) => void }) {
  const ctx: Ctx = JSON.parse(process.env.HERDR_PLUGIN_CONTEXT_JSON || "{}");
  const tab = ctx.tab_id ?? process.env.HERDR_TAB_ID;
  if (!tab) throw new Error("no tab in the plugin context");
  const reg = registryPath(o.stateDir);
  const known = readRegistry(reg)[tab];
  let alive = false;
  if (known) {
    try { alive = (await call("pane.get", { pane_id: known.pane })).pane?.tab_id === tab; } catch { alive = false; }
  }
  const step = decide(readRegistry(reg), tab, ctx.focused_pane_id, alive);
  o.log(`toggle tab=${tab} focused=${ctx.focused_pane_id} step=${JSON.stringify(step)}`);

  if (step.do === "close") {
    if (step.prev) await call("pane.focus", { pane_id: step.prev }).catch(() => {});
    await call("plugin.pane.close", { pane_id: step.pane }).catch((e) => o.log(`close: ${e.message}`));
    updateRegistry(reg, (r) => { delete r[tab]; });
    writeShared(sharedPath(tab), (p) => p.filter((x) => x.pane !== step.pane));
    return;
  }
  if (step.do === "focus") {
    updateRegistry(reg, (r) => { r[tab].prev = ctx.focused_pane_id; });
    await call("plugin.pane.focus", { pane_id: step.pane });
    // the tab got too narrow for a side panel since it opened (phone attached, window shrunk): take the tab
    try {
      const l: Layout = (await call("pane.layout", { pane_id: step.pane })).layout;
      if (!l.zoomed && !fitsBeside(l, colsFor(l, o.width, o.widthPercent))) await zoom(step.pane, true, o.log);
    } catch (e) { o.log(`layout: ${(e as Error).message}`); }
    const pid = readRegistry(reg)[tab]?.pid;
    if (pid) try { process.kill(pid, "SIGUSR1"); } catch { /* panel process gone; the pane will show it */ }
    return;
  }
  // open: below another plugin's panel if one is open in this tab, else on the right edge
  const [layout, peers] = await Promise.all([
    call("pane.layout", { pane_id: ctx.focused_pane_id }).then((r): Layout => r.layout),
    livePeers(tab, o.pluginId),
  ]);
  const below = peerTarget(layout, peers.map((p) => p.pane));
  const target = below ?? pickTarget(layout) ?? ctx.focused_pane_id;
  const env: Record<string, string> = {};
  if (ctx.workspace_cwd) env.BKT_PR_REVIEWS_CWD = ctx.workspace_cwd;
  if (ctx.focused_pane_id) env.BKT_PR_REVIEWS_PREV_PANE = ctx.focused_pane_id;
  const opened = await call("plugin.pane.open", {
    plugin_id: o.pluginId, entrypoint: "panel", placement: "split", direction: below ? "down" : "right",
    target_pane_id: target, focus: true, env,
  });
  const pane: string = opened.plugin_pane.pane.pane_id;
  updateRegistry(reg, (r) => { r[tab] = { ...r[tab], pane, prev: ctx.focused_pane_id }; });
  writeShared(sharedPath(tab), (p) => [...p.filter((x) => x.plugin !== o.pluginId), { plugin: o.pluginId, pane, opened: new Date().toISOString() }]);
  o.log(`opened ${pane} ${below ? `below ${below}` : `right of ${target}`}`);
  await place(pane, o.width, o.log, !!below, o.widthPercent);
}

/** Gives a freshly opened panel its size: `width` columns on the right, or the whole tab when that doesn't fit. */
export async function place(pane: string, width: number, log: (s: string) => void, stacked = false, percent?: number) {
  const l: Layout = (await call("pane.layout", { pane_id: pane })).layout;
  width = colsFor(l, width, percent);
  if (!fitsBeside(l, width)) { await zoom(pane, true, log); log(`zoomed ${pane}: tab is ${tabWidth(l)} columns`); }
  else if (!stacked) await resize(pane, width, log, l);
}

/** Sets the panel's split so the panel is `width` columns wide; one correction pass for borders. */
export async function resize(pane: string, width: number, log: (s: string) => void, known?: Layout) {
  for (let pass = 0; pass < 2; pass++) {
    // `known`: the layout the caller just fetched, so the first pass doesn't ask again
    const l: Layout = (pass === 0 && known) || (await call("pane.layout", { pane_id: pane })).layout;
    const me = l.panes.find((p) => p.pane_id === pane);
    const split = panelSplit(l, pane);
    if (!me || !split) { log(`resize: no split found for ${pane}`); return; }
    if (Math.abs(me.rect.width - width) <= 1) return;
    await call("layout.set_split_ratio", { pane_id: pane, path: splitPath(split.id), ratio: ratioFor(split, me.rect.width, width) });
  }
}

// ── from inside the panel ───────────────────────────────────────────────────────────────────────
/** Focus the pane the user came from; fall back to the left neighbour. */
export async function focusBack(stateDir: string): Promise<string | undefined> {
  const self = process.env.HERDR_PANE_ID, tab = process.env.HERDR_TAB_ID;
  if (!self) return "not running inside herdr";
  const prev = (tab && readRegistry(registryPath(stateDir))[tab]?.prev) || process.env.BKT_PR_REVIEWS_PREV_PANE;
  // a zoomed panel hides the pane to go back to: unzoom first
  try { if ((await call("pane.layout", { pane_id: self })).layout?.zoomed) await call("pane.zoom", { pane_id: self, mode: "off" }); } catch { /* older herdr */ }
  if (prev && prev !== self) {
    try { await call("pane.focus", { pane_id: prev }); return; } catch { /* closed meanwhile */ }
  }
  try { await call("pane.focus_direction", { pane_id: self, direction: "left" }); } catch (e) { return `can't leave the panel: ${(e as Error).message}`; }
}
/** Close the panel's own pane (after handing focus back). */
export async function closeSelf(stateDir: string) {
  const self = process.env.HERDR_PANE_ID, tab = process.env.HERDR_TAB_ID;
  if (!self) return false;
  await focusBack(stateDir);
  if (tab) {
    updateRegistry(registryPath(stateDir), (r) => { if (r[tab]?.pane === self) delete r[tab]; });
    writeShared(sharedPath(tab), (p) => p.filter((x) => x.pane !== self));
  }
  await call("plugin.pane.close", { pane_id: self });
  return true;
}
/** The panel registers its pid so the toggle can tell it to focus the input box. */
export function registerSelf(stateDir: string) {
  const self = process.env.HERDR_PANE_ID, tab = process.env.HERDR_TAB_ID;
  if (!self || !tab) return;
  updateRegistry(registryPath(stateDir), (r) => {
    const prev = r[tab]?.pane === self ? r[tab].prev : process.env.BKT_PR_REVIEWS_PREV_PANE;
    r[tab] = { pane: self, prev, pid: process.pid };
  });
}
