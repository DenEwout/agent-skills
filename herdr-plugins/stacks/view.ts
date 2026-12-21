// Pure view layer of the stacks panel: rows, frame rendering and the key reducer. It renders the backend's
// state document (app.ts, the same one `state --json` prints) and returns effects; stacks.ts carries them out.
// No terminal, file or docker I/O, so all of it runs in tests and in --snapshot.
import { formatDuration, type StackItem, type StacksState, whyNot } from "./app.ts";
import { clip, type Icons, pad, strWidth, UNICODE, wrapRanges } from "./text.ts";

export interface View {
  doc: StacksState;
  folds: Record<string, boolean>; // section id → folded, where I changed the default
  sel: string; // "section:<id>" or "item:<id>": survives reloads that reorder rows
  scroll: number; // first visible body line
  confirm?: { action: "down" | "stop"; ids: string[]; text: string }; // asked once, y confirms
  message?: { text: string; error?: boolean };
  help: boolean;
  helpScroll?: number; // first visible help line
  icons: Icons;
  canBack: boolean; // in a herdr panel esc goes back to the previous pane; elsewhere it does nothing
  now: number;
}
export const MAX_COLS = 80;
// Responsive breakpoints (herdr-plugins/UI.md, Sizes). The view draws for its own size, never the host's.
/** Up to this many rows the header is one line, the rule goes, and sections lose their blank separators. */
export const SHORT_ROWS = 12;
/** Up to this many rows the footer goes too. */
export const TINY_ROWS = 6;
/** Below this many columns wording gets shorter and the help puts the key above its text. */
export const NARROW_COLS = 34;
const footerRows = (rows: number) => (rows <= TINY_ROWS ? 0 : 1);
/** The first candidate that fits; the last one clipped when none does. */
export const fitOne = (cands: string[], width: number) => cands.find((c) => strWidth(c) <= width) ?? clip(cands[cands.length - 1], width);

export function initialView(doc: StacksState, p: Partial<View> = {}): View {
  const v: View = { doc, folds: {}, sel: "", scroll: 0, help: false, icons: UNICODE, canBack: false, now: Date.now(), ...p };
  return v.sel ? clampSel(v) : { ...v, sel: firstSel(v) };
}
/** The first orphan when there is one, else the first row. */
function firstSel(v: View): string {
  const rows = buildRows(v).filter(selectable);
  return (rows.find((r) => r.item) ?? rows[0])?.key ?? "";
}

// ── rows ────────────────────────────────────────────────────────────────────────────────────────
// Same shape as every panel (herdr-plugins/UI.md, Rows): col 0 selection bar, then the marker padded to the
// widest marker of the icon set, a space, then text. Detail lines of the selected row continue at the text column.
export type Style = "normal" | "dim" | "bold" | "accent" | "err";
/** `short`: shorter wordings for a placeholder that must not wrap; the first that fits is shown. */
export interface Part { text: string; style?: Style; spans?: [number, number, Style][]; selectedOnly?: boolean; short?: string[] }
export interface Row { kind: "section" | "item" | "info" | "blank"; key: string; section?: string; item?: StackItem; marker?: string; markerStyle?: Style; parts: Part[] }
export const selectable = (r: Row) => r.kind === "section" || r.kind === "item";
export const markerWidth = (ic: Icons) => Math.max(...[ic.open, ic.closed, ic.up, ic.stopped, ic.needs, ic.pending, ic.failed].map(strWidth));
const gutterOf = (ic: Icons) => 2 + markerWidth(ic);

const SECTION_ICON = (id: string, ic: Icons) => ({ orphans: ic.needs, "in-use": ic.up, kept: ic.ok, unattributed: ic.unknown, stopped: ic.stopped }[id] ?? ic.bullet);
export const isFolded = (v: View, id: string) => v.folds[id] ?? v.doc.sections.find((s) => s.id === id)?.folded ?? false;
const dimSection = (id: string) => id === "unattributed" || id === "stopped";

function itemMarker(i: StackItem, ic: Icons): [string, Style] {
  if (i.job?.status === "running") return [ic.pending, "dim"];
  if (i.job?.status === "failed") return [ic.failed, "err"];
  if (i.section === "orphans") return [ic.needs, "normal"];
  if (i.state === "stopped") return [ic.stopped, "dim"];
  return [ic.up, dimSection(i.section) ? "dim" : "normal"];
}
const home = (p: string) => (process.env.HOME && p.startsWith(process.env.HOME + "/") ? `~${p.slice(process.env.HOME.length)}` : p);

function itemRow(i: StackItem, ic: Icons): Row {
  const dim = dimSection(i.section);
  const [marker, markerStyle] = itemMarker(i, ic);
  const head = i.detail ? `${i.text}  ${i.detail.replace(/ /g, "\u00a0")}` : i.text;
  const parts: Part[] = [{ text: head, style: dim ? "dim" : "normal", spans: [[i.text.length, head.length, "dim"]] }];
  if (i.job?.status === "running") parts.push({ text: `${i.job.action === "stop" ? "stopping" : "removing"}`, style: "dim" });
  if (i.job?.status === "failed") parts.push({ text: `${i.job.action} failed: ${i.job.error ?? "unknown error"}`, style: "err", selectedOnly: true });
  const count = i.containers.running === i.containers.total ? `${i.containers.total}` : `${i.containers.running}/${i.containers.total}`;
  parts.push({ text: `${count} ${i.containers.total === 1 ? "container" : "containers"}`, style: "dim", selectedOnly: true });
  if (i.working_dir) parts.push({ text: home(i.working_dir), style: "dim", selectedOnly: true }); // long paths wrap, never cut
  if (!i.users.length && i.state !== "stopped") parts.push({ text: "no recorded user", style: "dim", selectedOnly: true });
  for (const u of i.users) {
    const what = u.status === "live" ? (u.agent_status ?? "live") : u.status;
    const text = `${ic.bullet} ${u.label}  ${what}`;
    parts.push({ text, style: u.status === "live" ? "normal" : "dim", spans: [[text.length - what.length, text.length, "dim"]], selectedOnly: true });
  }
  return { kind: "item", key: `item:${i.id}`, section: i.section, item: i, marker, markerStyle, parts };
}

/** `rows`: the terminal height; on short screens sections lose their blank separator lines. */
export function buildRows(v: View, rows = Infinity): Row[] {
  const ic = v.icons;
  const out: Row[] = [];
  const shown = v.doc.sections.filter((s) => s.count > 0); // empty sections take no rows at all
  if (!shown.length) {
    const reading = v.doc.docker.refreshed_at === null;
    return [{ kind: "info", key: "info:empty", marker: "", parts: [{ text: reading ? "reading docker…" : "no compose stacks on this machine", short: reading ? ["reading…"] : ["no compose stacks", "no stacks"], style: "dim" }] }];
  }
  for (const s of shown) {
    if (out.length && rows > SHORT_ROWS) out.push({ kind: "blank", key: `blank:${s.id}`, parts: [{ text: "" }] });
    const folded = isFolded(v, s.id);
    const icon = SECTION_ICON(s.id, ic);
    const text = `${icon} ${s.title}  ${s.summary}`;
    const a = icon.length + 1, b = a + s.title.length;
    out.push({ kind: "section", key: `section:${s.id}`, section: s.id, marker: folded ? ic.closed : ic.open, parts: [{ text, spans: [[a, b, "bold"], [b, text.length, "dim"]] }] });
    if (!folded) for (const i of s.items) out.push(itemRow(i, ic));
  }
  return out;
}

// ── frame ───────────────────────────────────────────────────────────────────────────────────────
const SGR: Record<Style, string> = { normal: "", dim: "2", bold: "1", accent: "36", err: "31" };
const SEL = "7";
const paint = (text: string, codes: string) => (codes && text ? `\x1b[${codes}m${text}\x1b[0m` : text);
export const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");

function layoutRow(r: Row, width: number, selected: boolean, ic: Icons): string[] {
  const out: string[] = [];
  const mw = markerWidth(ic), textCol = gutterOf(ic);
  const sel = selected ? SEL : "";
  const bar = selected ? paint(ic.bar, SGR.accent) : " ";
  let first = true;
  for (let p of r.parts) {
    if (p.selectedOnly && !selected) continue;
    if (p.short) p = { ...p, text: fitOne([p.text, ...p.short], width - textCol) };
    for (const [a, b] of wrapRanges(p.text, width - textCol, 0)) {
      const marker = first && r.marker
        ? paint(r.marker, [SGR[r.markerStyle ?? "normal"], sel].filter(Boolean).join(";")) + paint(" ".repeat(Math.max(0, mw - strWidth(r.marker))), sel)
        : paint(" ".repeat(mw), sel);
      first = false;
      let body = "", i = a;
      while (i < b) {
        const span = p.spans?.find(([x, y]) => i >= x && i < y);
        const end = span ? Math.min(b, span[1]) : Math.min(b, ...(p.spans ?? []).map(([x]) => x).filter((x) => x > i));
        const codes = [SGR[p.style ?? "normal"], span ? SGR[span[2]] : "", sel].filter(Boolean).join(";");
        body += paint(p.text.slice(i, end).replace(/\u00a0/g, " "), codes);
        i = end;
      }
      out.push(bar + marker + paint(" ", sel) + body + paint(" ".repeat(Math.max(0, width - textCol - strWidth(p.text.slice(a, b)))), sel));
    }
  }
  return out;
}
function bodyLines(v: View, rows: Row[], width: number) {
  const out: { text: string; row: number }[] = [];
  rows.forEach((r, k) => { for (const t of layoutRow(r, width, r.key === v.sel, v.icons)) out.push({ text: t, row: k }); });
  return out;
}

/**
 * Header: title and the number that matters, then the docker age (only when stale) or the first error. On a
 * short screen one line, without the rule. Nothing here wraps: every part has wordings from long to short.
 */
function top(v: View, cols: number, rows = Infinity): string[] {
  const ic = v.icons, d = v.doc, w = cols - 1;
  const bold = (t: string) => t.replace("stacks", paint("stacks", "1"));
  const mem = d.memory, n = `${d.running}`;
  const titles = [` stacks  ${d.summary}`, ` stacks  ${n} ${ic.sep} ${mem}`, ` stacks  ${mem}`, " stacks"];
  const errors = d.errors.filter((e) => !/^reading docker/.test(e));
  const age = d.docker.stale && d.docker.age_s !== null ? formatDuration(d.docker.age_s / 60) : "";
  if (rows <= SHORT_ROWS) {
    // one line: the title, then a marker of what line 2 would have said
    const tail = errors.length ? `  ${ic.failed}` : age ? `  ${age} ago` : "";
    const line = fitOne([...titles.slice(0, 3).map((t) => t + tail), ...titles], w);
    return [errors.length && line.endsWith(ic.failed) ? bold(line.slice(0, -ic.failed.length)) + paint(ic.failed, "31") : bold(line)];
  }
  const out = [bold(fitOne(titles, w))];
  if (errors.length) {
    const e = errors[0];
    // the whole error, else fewer and fewer of its words
    const words = e.split(" ");
    out.push(paint(fitOne(words.map((_, k) => ` ${words.slice(0, words.length - k).join(" ")}`), w), "31"));
  } else if (age) out.push(paint(fitOne([` docker ${age} ago${d.docker.refreshing ? ` ${ic.sep} reading` : ""}`, ` docker ${age} ago`, ` ${age} ago`], w), "2"));
  out.push(paint(ic.rule.repeat(cols), "2"));
  return out;
}

type HintKey = "primary" | "s" | "d" | "x" | "all" | "fold" | "refresh" | "back" | "close" | "help";
const HINT_ORDER: HintKey[] = ["primary", "s", "d", "x", "all", "fold", "refresh", "back", "close", "help"];
export function hints(v: View, row?: Row): string {
  if (v.help) return "j k scroll  any key back";
  if (v.confirm) return v.confirm.text;
  const h: Partial<Record<HintKey, string>> = {};
  const i = row?.item;
  if (row?.kind === "section") h.primary = "enter fold";
  else if (i?.actions.includes("focus")) h.primary = "enter go";
  if (i?.actions.includes("stop")) h.s = "s stop";
  if (i?.actions.includes("down")) h.d = "d down";
  if (i?.actions.includes("keep")) h.x = "x keep";
  if (row?.section === "orphans" && orphans(v).length > 1) h.all = "S X all";
  if (row?.kind === "item") h.fold = "space fold";
  h.refresh = "r refresh";
  if (v.canBack) h.back = "esc back";
  h.close = "q close";
  h.help = "? keys";
  return HINT_ORDER.filter((k) => h[k]).map((k) => h[k]!).join("  ");
}
function fitHints(text: string, width: number): string {
  if (strWidth(text) <= width) return text;
  const parts = text.split("  ");
  const tail = parts[parts.length - 1] === "? keys" ? parts.pop()! : undefined;
  while (parts.length && strWidth([...parts, tail].filter(Boolean).join("  ")) > width) parts.pop();
  return clip([...parts, tail].filter(Boolean).join("  "), width);
}

/** The confirm question, long to short: it never wraps. */
export const confirmText = (c: NonNullable<View["confirm"]>, width: number) => {
  const what = c.ids.length === 1 ? c.ids[0] : `${c.ids.length} orphans`;
  return fitOne([` ${c.action} ${what}? y confirms`, ` ${c.action} ${what}? y`, ` ${c.action}? y confirms`, ` ${c.action}? y`], width);
};

export const HELP: [string, string][] = [
  ["esc", "back to the pane you came from (herdr only)"],
  ["q, ctrl+c", "close the panel"],
  ["j k, up down", "move"],
  ["g G", "first, last"],
  ["pageup pagedown", "scroll"],
  ["enter", "go to the stack's live user; on a section: fold"],
  ["space", "fold the section you're in"],
  ["s", "stop the stack (docker compose stop)"],
  ["d", "down: remove its containers, asks once; volumes stay"],
  ["x", "keep an orphan: no orphan until it restarts"],
  ["S X", "stop, keep every orphan (S asks once)"],
  ["r", "refresh now"],
  ["?", "all keys"],
];

/** The key list; narrow screens put the key on its own line above its text. */
function helpLines(cols: number): string[] {
  const lines: string[] = [];
  const keyW = Math.max(...HELP.map(([k]) => strWidth(k))) + 2;
  for (const [k, d] of HELP) {
    if (cols < 40) {
      lines.push(` ${paint(k, "1")}`);
      for (const [a, b] of wrapRanges(d, cols - 4, 0)) lines.push(`   ${d.slice(a, b)}`);
    } else wrapRanges(d, cols - 2 - keyW, 0).forEach(([a, b], i) => lines.push(` ${paint(pad(i ? "" : k, keyW), i ? "" : "1")}${d.slice(a, b)}`));
  }
  return lines;
}

export function bodyHeight(v: View, cols: number, rows: number) {
  return Math.max(1, rows - top(v, Math.min(cols, MAX_COLS), rows).length - footerRows(rows));
}

/** Keeps the selected row, with its detail lines, inside the viewport. */
export function scrollToSelection(v: View, cols: number, rows: number): View {
  cols = Math.min(cols, MAX_COLS);
  const all = buildRows(v, rows);
  const k = all.findIndex((r) => r.key === v.sel);
  if (k < 0) return v;
  const lines = bodyLines(v, all, cols);
  const first = lines.findIndex((l) => l.row === k);
  let last = first;
  while (last + 1 < lines.length && lines[last + 1].row === k) last++;
  const h = bodyHeight(v, cols, rows);
  let scroll = v.scroll;
  if (first < scroll) scroll = first;
  if (last >= scroll + h) scroll = Math.min(first, last - h + 1);
  return { ...v, scroll: Math.max(0, scroll) };
}

export function render(v: View, cols: number, rows: number): string[] {
  cols = Math.min(cols, MAX_COLS);
  const out = top(v, cols, rows);
  const h = Math.max(1, rows - out.length - footerRows(rows));
  const all = buildRows(v, rows);
  if (v.help) {
    const lines = helpLines(cols);
    const from = Math.min(v.helpScroll ?? 0, Math.max(0, lines.length - h));
    for (let r = 0; r < h; r++) out.push(lines[from + r] ?? "");
    const below = lines.length - from - h;
    if (below > 0) out[out.length - 1] = paint(` ${v.icons.more} ${below} more`, "2");
  } else {
    const lines = bodyLines(v, all, cols);
    const scroll = Math.min(v.scroll, Math.max(0, lines.length - h));
    for (let r = 0; r < h; r++) out.push(lines[scroll + r]?.text ?? "");
    const below = lines.length - scroll - h;
    if (below > 0) out[out.length - 1] = paint(` ${v.icons.more} ${below} more`, "2");
  }
  const row = all.find((r) => r.key === v.sel);
  if (footerRows(rows)) out.push(v.message ? paint(clip(` ${v.message.text}`, cols), v.message.error ? "31" : "")
    : v.confirm ? paint(confirmText(v.confirm, cols), "1")
    : paint(" " + fitHints(hints(v, row), cols - 1), "2"));
  return out.slice(0, rows);
}

// ── keys ────────────────────────────────────────────────────────────────────────────────────────
export type Key = { name: "char"; ch: string } | { name: "enter" | "escape" | "up" | "down" | "home" | "end" | "pageup" | "pagedown" | "ctrl-c" | "tab" };

/** Splits a raw stdin chunk into keys. A lone ESC byte is Escape; other sequences are dropped. */
export function parseKeys(data: string): Key[] {
  const keys: Key[] = [];
  const seq: [string, Key][] = [
    ["\x1b[A", { name: "up" }], ["\x1b[B", { name: "down" }], ["\x1bOA", { name: "up" }], ["\x1bOB", { name: "down" }],
    ["\x1b[H", { name: "home" }], ["\x1b[F", { name: "end" }], ["\x1bOH", { name: "home" }], ["\x1bOF", { name: "end" }],
    ["\x1b[1~", { name: "home" }], ["\x1b[4~", { name: "end" }], ["\x1b[5~", { name: "pageup" }], ["\x1b[6~", { name: "pagedown" }],
  ];
  let i = 0;
  outer: while (i < data.length) {
    if (data[i] === "\x1b") {
      for (const [s, k] of seq) if (data.startsWith(s, i)) { keys.push(k); i += s.length; continue outer; }
      const m = data.slice(i).match(/^\x1b(\[[0-9;?]*[ -/]*[@-~]|O.)/);
      if (m) { i += m[0].length; continue; }
      keys.push({ name: "escape" });
      i++;
      continue;
    }
    const c = data[i], code = c.charCodeAt(0);
    if (c === "\r" || c === "\n") keys.push({ name: "enter" });
    else if (c === "\t") keys.push({ name: "tab" });
    else if (code === 0x03) keys.push({ name: "ctrl-c" });
    else if (code >= 0x20) { const ch = String.fromCodePoint(data.codePointAt(i)!); keys.push({ name: "char", ch }); i += ch.length; continue; }
    i++;
  }
  return keys;
}

export type Effect =
  | { type: "close" } | { type: "back" } | { type: "refresh" } | { type: "folds" }
  | { type: "focus"; pane: string }
  | { type: "act"; action: "stop" | "down" | "keep"; ids: string[] };

const orphans = (v: View) => v.doc.sections.find((s) => s.id === "orphans")?.items ?? [];

/** Applies a key. Returns the new view and at most one effect for the I/O layer. */
export function handleKey(v: View, k: Key, cols = 42, rows = 40): { view: View; effect?: Effect } {
  v = { ...v, message: undefined };
  if (k.name === "ctrl-c") return { view: v, effect: { type: "close" } };
  if (v.help) {
    const down = k.name === "down" || k.name === "pagedown" || (k.name === "char" && k.ch === "j");
    const up = k.name === "up" || k.name === "pageup" || (k.name === "char" && k.ch === "k");
    if (!down && !up) return { view: { ...v, help: false, helpScroll: 0 } };
    const h = bodyHeight(v, cols, rows), n = helpLines(Math.min(cols, MAX_COLS)).length;
    const page = k.name === "pageup" || k.name === "pagedown" ? Math.max(1, h - 1) : 1;
    return { view: { ...v, helpScroll: Math.max(0, Math.min(Math.max(0, n - h), (v.helpScroll ?? 0) + (down ? page : -page))) } };
  }
  const ch = k.name === "char" ? k.ch : "";
  if (v.confirm) {
    const c = v.confirm;
    if (ch === "y") return { view: { ...v, confirm: undefined }, effect: { type: "act", action: c.action, ids: c.ids } };
    return { view: { ...v, confirm: undefined, message: { text: "cancelled" } } };
  }
  if (k.name === "escape") return v.canBack ? { view: v, effect: { type: "back" } } : { view: v };
  const all = buildRows(v, rows), sel = all.filter(selectable);
  const at = Math.max(0, sel.findIndex((r) => r.key === v.sel));
  const cur = sel[at];
  const move = (to: number) => ({ view: { ...v, sel: sel[Math.max(0, Math.min(sel.length - 1, to))]?.key ?? "" } });
  const page = Math.max(1, bodyHeight(v, cols, rows) - 2);
  if (k.name === "down" || ch === "j") return move(at + 1);
  if (k.name === "up" || ch === "k") return move(at - 1);
  if (k.name === "home" || ch === "g") return move(0);
  if (k.name === "end" || ch === "G") return move(sel.length - 1);
  if (k.name === "pageup") return { view: { ...v, scroll: Math.max(0, v.scroll - page) } };
  if (k.name === "pagedown") return { view: { ...v, scroll: v.scroll + page } };
  if (ch === "q") return { view: v, effect: { type: "close" } };
  if (ch === "?") return { view: { ...v, help: true } };
  if (ch === "r") return { view: v, effect: { type: "refresh" } };
  if (ch === "S" || ch === "X") {
    const ids = orphans(v).filter((i) => i.actions.includes(ch === "S" ? "stop" : "keep")).map((i) => i.id);
    if (!ids.length) return { view: { ...v, message: { text: "no orphans" } } };
    if (ch === "X") return { view: v, effect: { type: "act", action: "keep", ids } };
    return { view: { ...v, confirm: { action: "stop", ids, text: `stop ${ids.length === 1 ? ids[0] : `${ids.length} orphans`}? y confirms` } } };
  }
  if (!cur) return { view: v };
  const fold = (id: string) => {
    const next = { ...v, folds: { ...v.folds, [id]: !isFolded(v, id) }, sel: `section:${id}` };
    return { view: next, effect: { type: "folds" } as Effect };
  };
  if (ch === " ") return cur.section ? fold(cur.section) : { view: v };
  if (cur.kind === "section") return k.name === "enter" ? fold(cur.section!) : { view: { ...v, message: ch && "sdx".includes(ch) ? { text: "select a stack first" } : undefined } };
  const i = cur.item!;
  // what's possible comes from the backend (actions, whyNot), so the panel and the CLI agree
  const not = (a: "focus" | "stop" | "down" | "keep") => ({ view: { ...v, message: { text: whyNot(i, a)! } } });
  if (k.name === "enter") return i.focus ? { view: v, effect: { type: "focus", pane: i.focus } } : not("focus");
  if (ch === "s") return i.actions.includes("stop") ? { view: v, effect: { type: "act", action: "stop", ids: [i.id] } } : not("stop");
  if (ch === "d") return i.actions.includes("down") ? { view: { ...v, confirm: { action: "down", ids: [i.id], text: `down ${i.id}? y confirms` } } } : not("down");
  if (ch === "x") return i.actions.includes("keep") ? { view: v, effect: { type: "act", action: "keep", ids: [i.id] } } : not("keep");
  return { view: v };
}
/** After a reload rows can move or vanish: keep the selection on the same thing, or the nearest row. */
export function clampSel(v: View): View {
  const sel = buildRows(v).filter(selectable);
  if (sel.some((r) => r.key === v.sel)) return v;
  // nothing was selected yet (the view opened before docker answered): start where a fresh view would
  if (!v.sel) return { ...v, sel: firstSel(v) };
  // an item that moved to another section, or whose section is folded: its section header
  const id = v.sel.slice(v.sel.indexOf(":") + 1);
  const section = v.doc.sections.find((s) => s.items.some((i) => i.id === id))?.id;
  const to = sel.find((r) => r.key === `section:${section}`);
  return { ...v, sel: to?.key ?? sel[0]?.key ?? "" };
}
