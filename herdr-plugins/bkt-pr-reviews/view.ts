// Pure view layer of the panel: state, rows, frame rendering and the key reducer. No terminal, file or
// network I/O, so all of it runs in tests and in --snapshot. panel.ts carries out the effects handleKey returns.
// Layout, keys, colours and frame code follow herdr-plugins/UI.md and herdr-plugins/journal/view.ts.
import type { Section } from "./derive.ts";
import type { Cache, PrEntry } from "./poll.ts";
import { isStale, itemsOf, rowStatus, SECTIONS, sectionQueue, queueable as canQueue, hasSession } from "./model.ts";
import type { AgentState, Review, Status } from "./reviews.ts";
import { clip, type Icons, markerWidth, pad, strWidth, UNICODE, wrapRanges } from "./text.ts";

export interface State {
  cache: Cache;
  reviews: Record<string, Review>;
  agents: Record<string, AgentState>;
  pollerPid?: number;
  canBack: boolean; // the host can move focus back (herdr TUI panel); elsewhere Esc does nothing
  collapsed: Set<string>; // section ids
  staleOpen: boolean; // stale review requests unfolded
  sel: number; // index into selectable rows
  scroll: number;
  message?: { text: string; error?: boolean; link?: string; fit?: string[] }; // fit: one-line wordings, long to short
  confirm?: string; // PR key waiting for a second x
  help: boolean;
  helpScroll?: number; // first visible help line
  icons: Icons;
  now: number;
  tick?: number; // animation frame, advanced by the panel while something runs
  staleDays: number;
}
export function initialState(p: Partial<State> & { cache: Cache }): State {
  return {
    reviews: {}, agents: {}, canBack: false, collapsed: new Set(), staleOpen: false, sel: 0, scroll: 0, help: false, icons: UNICODE,
    now: Date.now(), staleDays: 14, ...p,
  };
}

// ── time ────────────────────────────────────────────────────────────────────────────────────────
/** "40min", "5h", "3d": how long ago. */
export function ago(iso: string | undefined, now: number): string {
  if (!iso) return "never";
  const min = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000));
  if (min < 1) return "just now";
  if (min < 60) return `${min}min`;
  if (min < 48 * 60) return `${Math.round(min / 60)}h`;
  return `${Math.round(min / 1440)}d`;
}

// ── rows ────────────────────────────────────────────────────────────────────────────────────────
export type Style = "normal" | "dim" | "bold" | "accent" | "err" | "ok" | "warn" | "link" | "sublink";
export type RowKind = "section" | "pr" | "stale" | "info" | "blank";
// Every row has the same shape on screen (herdr-plugins/UI.md, Rows):
//   col 0  selection bar ▌    col 1  marker    col 2  space    col 3  text
// Wrapped lines continue at the text column. `selectedOnly` parts show only on the selected row.
export interface Part { text: string; style?: Style; spans?: [number, number, Style][]; selectedOnly?: boolean; url?: string; right?: { text: string; style: Style; url?: string } }
// url: the line is a link to it. right: text at the right edge of the part's first line (on a line of its own when it doesn't fit)
export interface Row { kind: RowKind; marker?: string; markerStyle?: Style; parts: Part[]; section?: Section; key?: string }
export const selectable = (r: Row) => r.kind !== "info" && r.kind !== "blank";
export const GUTTER = 3; // unicode and nerd; ascii markers can be wider, see gutterOf
/** Columns before a row's text: bar, marker (padded to the set's widest), space. */
export const gutterOf = (ic: Icons) => 2 + markerWidth(ic);

export { isStale, itemsOf, rowStatus, SECTIONS };
/** One colour per status, the same in the rows and in the header. */
export const STATUS_STYLE: Record<Status, Style> = { new: "accent", queued: "warn", running: "accent", ready: "ok", waiting: "warn", failed: "err", posted: "ok" };
const spinner = (s: State) => { const f = [...s.icons.spin]; return f[(s.tick ?? 0) % f.length]; };
/** "40s", "5min", "3h": how long something has been going on. */
export function lasted(iso: string | undefined, now: number): string {
  if (!iso) return "";
  const sec = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  return sec < 60 ? `${sec}s` : sec < 3600 ? `${Math.floor(sec / 60)}min` : `${Math.floor(sec / 3600)}h`;
}
/** True while a row is animated, so the panel knows to keep drawing frames. */
export const animated = (s: State) => Object.keys(s.reviews).some((k) => rowStatus(s, k).status === "running");
function marker(s: State, p: PrEntry, st: Status): string {
  const ic = s.icons;
  if (st === "running") return spinner(s);
  if (st === "new") return p.need!.section === "mention" ? ic.mention : p.need!.rereview ? ic.rereview : ic.new;
  return ic[st];
}

const BLANK: Row = { kind: "blank", parts: [{ text: "" }] };
const info = (text: string, section?: Section): Row => ({ kind: "info", section, parts: [{ text, style: "dim" }] });

function header(s: State, sec: (typeof SECTIONS)[number], summary: string, cols = 0): Row {
  const icon = s.icons[sec.icon];
  const label = `${icon} ${sec.title}${summary ? `  ${summary}` : ""}`;
  // a rule from the title to the edge sets the sections apart; left out when there's no room for it
  const room = cols - gutterOf(s.icons) - strWidth(label) - 1;
  const text = room >= 3 ? `${label} ${s.icons.rule.repeat(room)}` : label;
  const a = icon.length, b = a + 1 + sec.title.length;
  return {
    kind: "section", section: sec.id, marker: s.collapsed.has(sec.id) ? s.icons.closed : s.icons.open, markerStyle: "accent",
    parts: [{ text, spans: [[0, a, "accent"], [a + 1, b, "bold"], [b, text.length, "dim"]] }],
  };
}

/** From this width on a PR is laid out in columns: name and who on the left, title and outcome next to them. */
export const WIDE_COLS = 120;
const reasonOf = (s: State, p: PrEntry) => {
  const who = p.need!.section === "mine" ? p.need!.by : p.author.name;
  return [p.need!.reason, who && p.need!.section !== "mention" ? who : "", p.draft ? "draft" : "", ago(p.need!.since, s.now)].filter(Boolean).join(` ${s.icons.sep} `);
};
/** Width of the left column for a section's PRs: its longest name or who-line, within a third of the pane. */
const leftWidth = (s: State, items: PrEntry[], cols: number) =>
  Math.min(Math.floor(cols / 3), Math.max(0, ...items.map((p) => Math.max(strWidth(`${p.repo}#${p.id}`), strWidth(reasonOf(s, p))))));

function prRow(s: State, p: PrEntry, cols = 80, left = 0): Row {
  const I = s.icons;
  const { status, detail } = rowStatus(s, p.key);
  const stale = isStale(p, s);
  const id = `${p.repo}#${p.id}`;
  const base: Style = stale ? "dim" : "normal";
  const reason = reasonOf(s, p);
  const r = s.reviews[p.key];
  // a review that was asked for shows where it stands at the right of its first line, in the status colour
  const time = status === "running" ? lasted(r?.queuedAt && r.startedAt && r.queuedAt > r.startedAt ? r.queuedAt : r?.startedAt ?? r?.queuedAt, s.now)
    : status === "queued" ? lasted(r?.queuedAt, s.now)
    : r?.report?.at ? `${ago(r.report.at, s.now)}${ago(r.report.at, s.now) === "just now" ? "" : " ago"}` : "";
  const right = status === "new" ? undefined : { text: [status, time].filter(Boolean).join(" "), style: STATUS_STYLE[status] };
  const title = p.title || "(no title)";
  // what the review says: the outcome, or what it is doing
  const outcome = status !== "new" && detail ? detail : "";
  const outcomeStyle: Style = status === "failed" ? "err" : status === "running" || status === "queued" ? "dim" : "normal";
  // the report's address, always there and a real link: ctrl+click opens it in the browser of whoever looks at it
  const url = r?.report?.artifact;
  const branch: Part = { text: `${p.source} ${I.to} ${p.target}${status === "new" && detail ? ` ${I.sep} ${detail}` : ""}`, style: "accent", selectedOnly: true };
  const dirty: Part[] = r?.dirty ? [{ text: "pr closed, worktree has changes: left alone", style: "err", selectedOnly: true }] : [];
  let parts: Part[];
  if (cols >= WIDE_COLS && left > 0) {
    // lines in columns: name | title | status, then who | outcome | report, then the PR's address. A title that is too long is cut
    // (the PR opens with o); nothing wraps, so the columns stay straight.
    const room = (rightText?: string) => cols - gutterOf(I) - left - 2 - (rightText ? strWidth(rightText) + 2 : 0);
    const line = (a: string, aStyle: Style, b: string, bStyle: Style, rightPart?: Part["right"]): Part => {
      const l = pad(clip(a, left), left), m = clip(b, Math.max(0, room(rightPart?.text)));
      const text = m ? `${l}  ${m}` : a;
      return { text, style: "normal", spans: [[0, a.length, aStyle], [l.length + 2, text.length, bStyle]], right: rightPart };
    };
    parts = [line(id, stale ? "dim" : "bold", title, base, right)];
    parts.push(line(reason, "dim", outcome, outcomeStyle, url ? { text: url, style: "link", url } : undefined));
    // the PR's own address under it, quieter than the report's
    if (p.url) parts.push({ text: p.url, style: "sublink", url: p.url });
    parts.push(branch, ...dirty);
  } else {
    parts = [
      { text: id, style: stale ? "dim" : "bold", right },
      { text: title, style: base },
      { text: reason, style: "dim" },
    ];
    if (outcome) parts.push({ text: outcome, style: outcomeStyle });
    parts.push(branch, ...dirty);
    // the PR's own address, quieter than the report's
    if (p.url) parts.push({ text: p.url, style: "sublink", url: p.url });
    if (url) parts.push({ text: url, style: "link", url });
  }
  const markerStyle: Style = status === "new" ? (stale ? "dim" : "accent") : STATUS_STYLE[status];
  return { kind: "pr", section: p.need!.section, key: p.key, marker: marker(s, p, status), markerStyle, parts };
}

export function buildRows(s: State, cols = 80): Row[] {
  const rows: Row[] = [];
  const narrow = cols < NARROW_COLS;
  // a poll error in full (the header only says that the poll failed): body text wraps, so nothing is cut
  if (s.cache.lastError) rows.push({ kind: "info", parts: [{ text: `${s.icons.failed} ${s.cache.lastError.message}`, style: "err" }] }, BLANK);
  for (const sec of SECTIONS) {
    const items = itemsOf(s, sec.id);
    const fresh = items.filter((p) => !isStale(p, s));
    const stale = items.filter((p) => isStale(p, s));
    const summary = items.length ? `${fresh.length}${stale.length && !narrow ? ` ${s.icons.sep} ${stale.length} stale` : ""}` : "";
    if (rows.length && rows[rows.length - 1] !== BLANK) rows.push(BLANK);
    rows.push(header(s, sec, summary, cols));
    if (s.collapsed.has(sec.id)) continue;
    if (!items.length) { rows.push(info(sec.empty, sec.id)); continue; }
    const left = leftWidth(s, s.staleOpen ? items : fresh, cols);
    for (const p of fresh) rows.push(prRow(s, p, cols, left));
    if (stale.length) {
      rows.push({ kind: "stale", section: sec.id, marker: s.staleOpen ? s.icons.open : s.icons.closed, markerStyle: "accent",
        parts: [{ text: narrow ? `${stale.length} older` : `${stale.length} older than ${s.staleDays}d`, style: "dim" }] });
      if (s.staleOpen) for (const p of stale) rows.push(prRow(s, p, cols, left));
    }
  }
  return rows;
}
export const rowsOf = buildRows;
export const selectedRow = (s: State, cols = 80) => rowsOf(s, cols).filter(selectable)[s.sel];

// ── frame ───────────────────────────────────────────────────────────────────────────────────────
const SGR: Record<Style, string> = { normal: "", dim: "2", bold: "1", accent: "36", err: "31", ok: "32", warn: "33", link: "4;36", sublink: "2;4" };
const SEL = "7";
const paint = (text: string, codes: string) => (codes && text ? `\x1b[${codes}m${text}\x1b[0m` : text);
export const stripAnsi = (s: string) => s.replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, "").replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");
/** OSC 8 hyperlink around text. */
export const link = (url: string, text: string) => `\x1b]8;;${url}\x1b\\${text}\x1b]8;;\x1b\\`;

/** Wraps a row into styled screen lines of exactly `width` columns, selection bar included. */
function layoutRow(r: Row, width: number, selected: boolean, ic: Icons): string[] {
  const out: string[] = [];
  const sel = selected ? SEL : "";
  // the selected row is one inverse block: colours inside it would turn into coloured boxes, so they are dropped
  const mix = (...codes: string[]) => codes.flatMap((c) => c.split(";")).filter((c) => c && !(selected && /^3\d$/.test(c))).join(";");
  const bar = selected ? paint(ic.bar, SGR.accent) : " ";
  const mw = markerWidth(ic), gutter = 2 + mw;
  let first = true;
  // a right text that doesn't fit next to its line gets a line of its own under it, so it is never lost
  const fits = (p: Part) => !p.right || strWidth(p.text) + 2 + strWidth(p.right.text) <= width - gutter;
  const parts = r.parts.flatMap((p) => (fits(p) ? [p] : [{ ...p, right: undefined }, { text: p.right!.text, style: p.right!.style, url: p.right!.url }]));
  for (const p of parts) {
    if (p.selectedOnly && !selected) continue;
    const rw = p.right ? strWidth(p.right.text) : 0;
    // the right text needs room next to the whole first line, with two columns between them
    let right = p.right && strWidth(p.text) + 2 + rw <= width - gutter ? p.right : undefined;
    for (const [a, b] of wrapRanges(p.text, width - gutter, 0)) {
      const marker = first && r.marker
        ? paint(r.marker, mix(SGR[r.markerStyle ?? "normal"], sel)) + paint(" ".repeat(Math.max(0, mw - strWidth(r.marker))), sel)
        : paint(" ".repeat(mw), sel);
      first = false;
      let body = "", i = a;
      while (i < b) {
        const span = p.spans?.find(([x, y]) => i >= x && i < y);
        const end = span ? Math.min(b, span[1]) : Math.min(b, ...(p.spans ?? []).map(([x]) => x).filter((x) => x > i));
        const codes = mix(SGR[p.style ?? "normal"], span ? SGR[span[2]] : "", sel);
        body += paint(p.text.slice(i, end), codes);
        i = end;
      }
      const fill = " ".repeat(Math.max(0, width - gutter - strWidth(p.text.slice(a, b)) - (right ? rw : 0)));
      out.push(bar + marker + paint(" ", sel) + (p.url ? link(p.url, body) : body) + paint(fill, sel) + (right ? (right.url ? link(right.url, paint(right.text, mix(SGR[right.style], sel))) : paint(right.text, mix(SGR[right.style], sel))) : ""));
      right = undefined;
    }
  }
  return out;
}

interface Line { text: string; row: number }
/** From this height on, PRs get a divider between them. */
export const SPACED_ROWS = 30;
function bodyLines(rows: Row[], selRow: number, width: number, ic: Icons, spaced = false): Line[] {
  const out: Line[] = [];
  rows.forEach((r, k) => {
    for (const t of layoutRow(r, width, k === selRow, ic)) out.push({ text: t, row: k });
    // a thin rule between PRs, from the text column to the edge
    if (spaced && r.kind === "pr" && rows[k + 1]?.kind === "pr") out.push({ text: " ".repeat(gutterOf(ic)) + paint(ic.divider.repeat(Math.max(0, width - gutterOf(ic))), "2"), row: -1 });
  });
  return out;
}

type HintKey = "primary" | "e" | "s" | "S" | "a" | "o" | "x" | "fold" | "r" | "back" | "close" | "help";
const HINT_ORDER: HintKey[] = ["primary", "e", "s", "S", "a", "o", "x", "fold", "r", "back", "close", "help"];
export function hints(s: State, row?: Row): string {
  if (s.help) return "j k scroll  any other key: back";
  const h: Partial<Record<HintKey, string>> = {};
  const E = "enter"; // keys are written as text (UI.md)
  if (row?.kind === "section") h.primary = `${E} fold`;
  if (row?.kind === "stale") h.primary = s.staleOpen ? `${E} fold` : `${E} show`;
  if (row?.kind === "pr") {
    const r = s.reviews[row.key!];
    const live = hasSession(r);
    const st = rowStatus(s, row.key!).status;
    const report = st === "ready" && !!r?.report?.artifact;
    h.primary = report ? `${E} report` : live ? `${E} session` : `${E} start`;
    if (report && live) h.e = "e session";
    if (st !== "queued" && st !== "running") h.s = "s queue";
    h.S = "S all";
    if (r?.report?.artifact && !report) h.a = "a report";
    h.o = "o open";
    if (r) h.x = "x clean";
  }
  if (row && row.kind !== "section") h.fold = "space fold";
  h.r = "r refresh";
  if (s.canBack) h.back = "esc back";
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

export const HELP: [string, string][] = [
  ["esc", "back to the pane you came from (herdr panel only)"],
  ["q, ctrl+c", "close the panel"],
  ["j k, arrows", "move"],
  ["tab, shift+tab", "next, previous section"],
  ["g G", "first, last"],
  ["pageup pagedown", "scroll"],
  ["enter", "open the report of a ready review; otherwise focus the PR's review session, start it if there is none; fold a section"],
  ["e", "focus the PR's review session, start it if there is none"],
  ["space", "fold the section you're in"],
  ["s", "queue a review of this PR"],
  ["S", "queue reviews for every PR in the section"],
  ["a", "open the review report (claude.ai artifact)"],
  ["o", "open the PR in Bitbucket"],
  ["x", "remove the PR's worktree and close its session (asks once)"],
  ["r", "poll Bitbucket now"],
];

export interface Frame { lines: string[]; linkAt?: [number, number] } // linkAt: 0-based row/col of the message link

// ── sizes (UI.md, Sizes) ───────────────────────────────────────────────────────────────────────
/** Up to this many rows the header is one line and the rule is dropped. */
export const SHORT_ROWS = 12;
/** Up to this many rows the footer is dropped too. */
export const TINY_ROWS = 6;
/** Below this many columns: shorter wording, help with the key above its text. */
export const NARROW_COLS = 34;
/** The first candidate that fits; the last one clipped when none does. */
const fitIndex = (cands: string[], width: number) => {
  const i = cands.findIndex((c) => strWidth(c) <= width);
  return i >= 0 ? i : cands.length - 1;
};
type Seg = [string, string]; // text, SGR codes
/** Picks the first list of segments whose joined text fits, and paints it; nothing wraps. */
function fitSegs(cands: Seg[][], width: number, sep: string): string {
  const texts = cands.map((c) => c.map(([t]) => t).join(sep));
  const i = fitIndex(texts, width);
  if (strWidth(texts[i]) > width) return clip(texts[i], width);
  return cands[i].map(([t, c]) => paint(t, c)).join(paint(sep, "2"));
}

/** What the review sessions are doing, most urgent first: "⠹ 2 running", "◦ 1 queued", "✓ 3 ready". */
function activity(s: State): Seg[] {
  const n: Partial<Record<Status, number>> = {};
  for (const k of Object.keys(s.reviews)) { const st = rowStatus(s, k).status; n[st] = (n[st] ?? 0) + 1; }
  const order: Status[] = ["failed", "waiting", "running", "queued", "ready", "posted"];
  return order.filter((st) => n[st]).map((st, i) =>
    [`${i ? "" : " "}${st === "running" ? spinner(s) : s.icons[st as Exclude<Status, "new">]} ${n[st]} ${st}`, SGR[STATUS_STYLE[st]]] as Seg);
}

/** Header (one or two lines that never wrap), on tall screens what the sessions are doing, and the rule. */
function top(s: State, cols: number, rows = Infinity): string[] {
  const out: string[] = [];
  const c = s.cache;
  const ic = s.icons;
  const w = cols - 1;
  const sep = ` ${ic.sep} `;
  const need = Object.values(c.prs).filter((p) => p.need).length;
  const count: Seg[] = need === 0 ? [["nothing needs you", "2"], ["0", "2"]] : [[`${need} need${need === 1 ? "s" : ""} you`, "1"], [`${need}`, "1"]];
  let state: string[], err = false;
  if (!s.pollerPid) { state = [`${ic.failed} poller not running, r starts it`, `${ic.failed} poller off, r starts it`, `${ic.failed} poller off`]; err = true; }
  else if (c.lastError) { state = [`${ic.failed} poll failed, see below`, `${ic.failed} poll failed`]; err = true; }
  else if (!c.lastPoll) state = [`${ic.running} first poll`];
  else {
    const age = ago(c.lastPoll, s.now);
    state = [
      `polled ${age} ago${sep}${c.calls.count} calls/h${c.deferred ? `${sep}${c.deferred} waiting` : ""}`,
      `polled ${age} ago${sep}${c.calls.count} calls/h`, `polled ${age} ago`, `${age} ago`,
    ];
  }
  const st = (t: string): Seg => [t, err ? "31" : "2"];
  const title: Seg = [" PR reviews", "1;36"];
  if (rows <= SHORT_ROWS) {
    // one line: title, the count, then as much poller state as fits
    out.push(fitSegs([
      ...state.map((t) => [title, count[0], st(t)]), ...state.map((t) => [title, count[1], st(t)]),
      [title, count[0]], [title, count[1]], [title],
    ], w, sep));
  } else {
    out.push(fitSegs([[title, [c.workspace, ""]], [title]], w, sep));
    out.push(fitSegs([
      // poller state beats the longer count wording: every state with the long count, then with the short one
      ...state.map((t) => [[" " + count[0][0], count[0][1]] as Seg, st(t)]),
      ...state.map((t) => [[" " + count[1][0], count[1][1]] as Seg, st(t)]),
      [[" " + count[0][0], count[0][1]]], [[" " + count[1][0], count[1][1]]],
    ], w, sep));
    const act = activity(s);
    if (act.length) out.push(fitSegs([act, act.slice(0, 3), act.slice(0, 2), act.slice(0, 1)], w, "  "));
    out.push(paint(ic.rule.repeat(cols), "2"));
  }
  return out;
}

/** Footer lines: a message wraps (a URL is always shown whole), hints never do; none on tiny screens. */
function footer(s: State, cols: number, rows: number): { lines: string[]; linkAt?: number } {
  if (s.message?.fit) {
    // a note: one line, the first wording that fits, never wrapped; nothing extra on a tiny screen
    if (rows <= TINY_ROWS) return { lines: [] };
    const f = s.message.fit.map((x) => " " + x);
    return { lines: [paint(clip(f[fitIndex(f, cols)], cols), "36")] };
  }
  if (s.message) {
    const t = s.message.text;
    const parts = wrapRanges(t, cols - 1, 1).slice(0, Math.max(1, Math.min(4, rows - 2)));
    const lines = parts.map(([a, b], k) => {
      const text = (k ? "  " : " ") + t.slice(a, b);
      return s.message!.link ? paint(link(s.message!.link, text), "36") : paint(text, s.message!.error ? "31" : "36");
    });
    return { lines, linkAt: s.message.link ? 0 : undefined };
  }
  if (rows <= TINY_ROWS) return { lines: [] };
  return { lines: [paint(" " + fitHints(hints(s, selectedRow(s, cols)), cols - 1), "2")] };
}

/** The key list; narrow screens put the key on its own line above its text. */
export function helpLines(cols: number): string[] {
  const lines: string[] = [];
  const keyW = Math.max(...HELP.map(([k]) => strWidth(k))) + 2;
  for (const [k, d] of HELP) {
    if (cols < 40) {
      lines.push(` ${paint(clip(k, cols - 1), "36")}`);
      for (const [a, b] of wrapRanges(d, cols - 3, 0)) lines.push(`  ${d.slice(a, b)}`);
    } else wrapRanges(d, cols - 2 - keyW, 0).forEach(([a, b], i) => lines.push(` ${paint(pad(i ? "" : k, keyW), i ? "" : "36")}${d.slice(a, b)}`));
  }
  return lines;
}

export function bodyHeight(s: State, cols: number, rows: number) {
  return Math.max(1, rows - top(s, cols, rows).length - footer(s, cols, rows).lines.length);
}

/** Keeps the selected row, with its detail lines, inside the viewport. */
export function scrollToSelection(s: State, cols: number, rows: number): State {
  const all = rowsOf(s, cols);
  const target = all.filter(selectable)[s.sel];
  if (!target) return s;
  const k = all.indexOf(target);
  const lines = bodyLines(all, k, cols, s.icons, rows >= SPACED_ROWS);
  const first = lines.findIndex((l) => l.row === k);
  let last = first;
  while (last + 1 < lines.length && lines[last + 1].row === k) last++;
  const h = bodyHeight(s, cols, rows);
  let scroll = s.scroll;
  if (first < scroll) scroll = first;
  if (last >= scroll + h) scroll = Math.min(first, last - h + 1);
  if (first === scroll && first > 0 && last - first + 2 <= h && all[lines[first - 1].row]?.kind === "section") scroll = first - 1;
  return { ...s, scroll: Math.max(0, scroll) };
}

/** Content uses the full width of the pane (UI.md, Sizes). */
export function render(s: State, cols: number, rows: number): Frame {
  const out = top(s, cols, rows);
  const foot = footer(s, cols, rows);
  const h = Math.max(0, rows - out.length - foot.lines.length);
  const more = (below: number) => paint(clip(` ${s.icons.more} ${below} more`, cols), "2");
  if (s.help) {
    const lines = helpLines(cols);
    const from = Math.min(s.helpScroll ?? 0, Math.max(0, lines.length - h));
    for (let r = 0; r < h; r++) out.push(lines[from + r] ?? "");
    const below = lines.length - from - h;
    if (below > 0 && h > 0) out[out.length - 1] = more(below);
  } else {
    const all = rowsOf(s, cols);
    const sel = all.filter(selectable)[s.sel];
    const lines = bodyLines(all, all.indexOf(sel), cols, s.icons, rows >= SPACED_ROWS);
    const scroll = Math.min(s.scroll, Math.max(0, lines.length - h));
    for (let r = 0; r < h; r++) out.push(lines[scroll + r]?.text ?? "");
    const below = lines.length - scroll - h;
    if (below > 0 && h > 1) out[out.length - 1] = more(below);
  }
  const linkAt: [number, number] | undefined = foot.linkAt !== undefined ? [out.length + foot.linkAt, 1] : undefined;
  out.push(...foot.lines);
  return { lines: out.slice(0, rows), linkAt };
}

// ── keys ────────────────────────────────────────────────────────────────────────────────────────
export type Key =
  | { name: "char"; ch: string }
  | { name: "enter" | "tab" | "backtab" | "escape" | "backspace" | "delete" | "up" | "down" | "left" | "right" | "home" | "end" | "pageup" | "pagedown" | "ctrl-c" };

/** Splits a raw stdin chunk into keys. A lone ESC byte is Escape. */
export function parseKeys(data: string): Key[] {
  const keys: Key[] = [];
  const seq: [string, Key | undefined][] = [
    ["\x1b[A", { name: "up" }], ["\x1b[B", { name: "down" }], ["\x1b[C", { name: "right" }], ["\x1b[D", { name: "left" }],
    ["\x1bOA", { name: "up" }], ["\x1bOB", { name: "down" }], ["\x1bOC", { name: "right" }], ["\x1bOD", { name: "left" }],
    ["\x1b[H", { name: "home" }], ["\x1b[F", { name: "end" }], ["\x1bOH", { name: "home" }], ["\x1bOF", { name: "end" }],
    ["\x1b[1~", { name: "home" }], ["\x1b[4~", { name: "end" }], ["\x1b[3~", { name: "delete" }],
    ["\x1b[5~", { name: "pageup" }], ["\x1b[6~", { name: "pagedown" }], ["\x1b[Z", { name: "backtab" }],
    ["\x1b[200~", undefined], ["\x1b[201~", undefined], ["\x1b[I", undefined], ["\x1b[O", undefined],
  ];
  let i = 0;
  outer: while (i < data.length) {
    if (data[i] === "\x1b") {
      for (const [q, k] of seq) if (data.startsWith(q, i)) { if (k) keys.push(k); i += q.length; continue outer; }
      const m = data.slice(i).match(/^\x1b(\[[0-9;?]*[ -/]*[@-~]|O.)/);
      if (m) { i += m[0].length; continue; }
      keys.push({ name: "escape" });
      i++;
      continue;
    }
    const c = data[i], code = c.charCodeAt(0);
    if (c === "\r" || c === "\n") keys.push({ name: "enter" });
    else if (c === "\t") keys.push({ name: "tab" });
    else if (code === 0x7f || code === 0x08) keys.push({ name: "backspace" });
    else if (code === 0x03) keys.push({ name: "ctrl-c" });
    else if (code >= 0x20) {
      const ch = String.fromCodePoint(data.codePointAt(i)!);
      keys.push({ name: "char", ch });
      i += ch.length;
      continue;
    }
    i++;
  }
  return keys;
}

export type Effect =
  | { type: "close" }
  | { type: "back" }
  | { type: "enter"; key: string } // focus or start the session
  | { type: "queue"; keys: string[] }
  | { type: "open"; url: string; what: string }
  | { type: "cleanup"; key: string }
  | { type: "refresh" }
  | { type: "collapsed" };

const say = (s: State, text: string, error = false) => ({ state: { ...s, message: { text, error } } });

/** Applies a key. Returns the new state and at most one effect for the I/O layer. */
export function handleKey(s: State, k: Key, cols = 42, rows = 40): { state: State; effect?: Effect } {
  const confirming = s.confirm;
  s = { ...s, message: undefined, confirm: undefined };
  if (k.name === "ctrl-c") return { state: s, effect: { type: "close" } };
  if (s.help) {
    // help scrolls with j k, the arrows and page keys; any other key closes it
    const down = k.name === "down" || k.name === "pagedown" || (k.name === "char" && k.ch === "j");
    const up = k.name === "up" || k.name === "pageup" || (k.name === "char" && k.ch === "k");
    if (!down && !up) return { state: { ...s, help: false, helpScroll: 0 } };
    const h = bodyHeight(s, cols, rows), n = helpLines(cols).length;
    const page = k.name === "pageup" || k.name === "pagedown" ? Math.max(1, h - 1) : 1;
    return { state: { ...s, helpScroll: Math.max(0, Math.min(Math.max(0, n - h), (s.helpScroll ?? 0) + (down ? page : -page))) } };
  }
  if (k.name === "escape") return s.canBack ? { state: s, effect: { type: "back" } } : { state: s };
  const ch = k.name === "char" ? k.ch : "";
  if (ch === "q") return { state: s, effect: { type: "close" } };
  if (ch === "?") return { state: { ...s, help: true } };
  if (ch === "r") return { state: { ...s, message: { text: `${s.icons.running} polling` } }, effect: { type: "refresh" } };
  const page = Math.max(1, bodyHeight(s, cols, rows) - 2);
  if (k.name === "pageup") return { state: { ...s, scroll: Math.max(0, s.scroll - page) } };
  if (k.name === "pagedown") return { state: { ...s, scroll: s.scroll + page } };

  const sel = rowsOf(s).filter(selectable);
  const n = sel.length;
  const cur = sel[Math.min(s.sel, n - 1)];
  const move = (to: number) => ({ state: { ...s, sel: n ? Math.max(0, Math.min(n - 1, to)) : 0 } });
  if (k.name === "down" || ch === "j") return move(s.sel + 1);
  if (k.name === "up" || ch === "k") return move(s.sel - 1);
  if (k.name === "home" || ch === "g") return move(0);
  if (k.name === "end" || ch === "G") return move(n - 1);
  if (!cur) return { state: s };
  if (k.name === "tab" || k.name === "backtab") {
    // next (shift+tab: previous) section header, wrapping
    const heads = sel.map((r, i) => (r.kind === "section" ? i : -1)).filter((i) => i >= 0);
    if (!heads.length) return { state: s };
    const at = Math.min(s.sel, n - 1);
    const to = k.name === "tab" ? heads.find((i) => i > at) ?? heads[0] : [...heads].reverse().find((i) => i < at) ?? heads[heads.length - 1];
    return move(to);
  }

  const fold = (id: Section) => {
    const collapsed = new Set(s.collapsed);
    collapsed.has(id) ? collapsed.delete(id) : collapsed.add(id);
    const next = { ...s, collapsed };
    const idx = buildRows(next).filter(selectable).findIndex((r) => r.kind === "section" && r.section === id);
    return { state: { ...next, sel: Math.max(0, idx) }, effect: { type: "collapsed" } as Effect };
  };
  const staleToggle = () => {
    const next = { ...s, staleOpen: !s.staleOpen };
    const idx = buildRows(next).filter(selectable).findIndex((r) => r.kind === "stale" && r.section === cur.section);
    return { state: { ...next, sel: Math.max(0, idx) } };
  };
  if (ch === " ") return cur.section ? fold(cur.section) : { state: s };
  const queueable = (key: string) => canQueue(s, key);
  if (ch === "S") {
    const keys = sectionQueue(s, cur.section!);
    return keys.length ? { state: s, effect: { type: "queue", keys } } : say(s, "nothing to queue in this section");
  }

  if (k.name === "enter") {
    if (cur.kind === "section") return fold(cur.section!);
    if (cur.kind === "stale") return staleToggle();
    if (cur.kind === "pr") {
      // a finished review: the report is what I want next; e still goes to the session
      const art = rowStatus(s, cur.key!).status === "ready" ? s.reviews[cur.key!]?.report?.artifact : undefined;
      return art ? { state: s, effect: { type: "open", url: art, what: "report" } } : { state: s, effect: { type: "enter", key: cur.key! } };
    }
    return { state: s };
  }
  if (cur.kind !== "pr") {
    if ("saoxe".includes(ch) && ch) return say(s, "select a PR first");
    return { state: s };
  }
  const key = cur.key!;
  const review = s.reviews[key];
  const pr = s.cache.prs[key];
  if (ch === "s") return queueable(key) ? { state: s, effect: { type: "queue", keys: [key] } } : say(s, `already ${rowStatus(s, key).status}`);
  if (ch === "e") return { state: s, effect: { type: "enter", key } };
  if (ch === "a") return review?.report?.artifact
    ? { state: s, effect: { type: "open", url: review.report.artifact, what: "report" } }
    : say(s, "no report yet: s queues a review");
  if (ch === "o") return pr ? { state: s, effect: { type: "open", url: pr.url, what: "pr" } } : { state: s };
  if (ch === "x") {
    if (!review) return say(s, "no worktree or session for this PR");
    if (confirming === key) return { state: s, effect: { type: "cleanup", key } };
    return { state: { ...s, confirm: key, message: { text: `x again: remove worktree and session of ${pr?.repo}#${pr?.id}` } } };
  }
  return { state: s };
}

/** After a reload the selectable list can shift; keep the selection in range. */
export function clampSelection(s: State): State {
  const n = rowsOf(s).filter(selectable).length;
  return { ...s, sel: Math.max(0, Math.min(s.sel, n - 1)) };
}

/** Index of the first selectable PR row, for the selection when the panel opens. */
export function firstPr(s: State): number {
  return Math.max(0, rowsOf(s).filter(selectable).findIndex((r) => r.kind === "pr"));
}
