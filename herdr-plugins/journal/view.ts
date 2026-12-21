// Pure view layer of the journal panel: state, rows, frame rendering and the key reducer. No terminal or
// file I/O, so all of it runs in tests and in --snapshot. journal.ts carries out the effects handleKey returns.
import { formatDuration, isAuto, parseTimeEntry, rangeLabel, type Scope, stripMarker, TOTAL_RE } from "./format.ts";
import { layoutOf, type Run, shiftDay, type Todo } from "./model.ts";
import { charWidth, clip, type Icons, markerWidth, pad, strWidth, UNICODE, wrapRanges } from "./text.ts";

export type Focus = "input" | "note";
export interface State {
  scope?: Scope;
  scopes: Scope[]; // for the picker when the workspace has no scope
  scopesError?: string; // scopes.json missing or unreadable
  cwd: string;
  today: string;
  day: string; // the day being viewed; input always goes to today
  md?: string; // undefined: no note for that day
  todos: Todo[];
  gaps: [number, number][];
  hasActivity: boolean; // an activity log exists for the viewed day
  collapsed: Set<string>;
  focus: Focus;
  input: string;
  cursor: number; // in code points
  sel: number; // index into selectable rows
  scroll: number; // first visible body line
  runs: Run[];
  message?: { text: string; error?: boolean };
  help: boolean;
  helpScroll?: number; // first visible help line
  icons: Icons;
  canBack: boolean; // the host can move focus back (herdr TUI panel); elsewhere esc does nothing
  now: number;
}
/** Content never gets wider than this; beyond it the view stays a left-aligned column. */
export const MAX_COLS = 80;
// Responsive breakpoints (herdr-plugins/UI.md, Sizes). The view asks its own size, never the host's.
/** Up to this many rows the header is one line and the rule is dropped. */
export const SHORT_ROWS = 12;
/** Up to this many rows the footer is dropped too. */
export const TINY_ROWS = 6;
/** Below this many columns nesting indents one column and the help stacks key above text. */
export const NARROW_COLS = 34;
const footerRows = (rows: number) => (rows <= TINY_ROWS ? 0 : 1);
/** The first candidate that fits; the last one clipped when none does. */
const fitOne = (cands: string[], width: number) => cands.find((c) => strWidth(c) <= width) ?? clip(cands[cands.length - 1], width);
export function initialState(p: Partial<State> & { cwd: string; today: string }): State {
  return {
    scopes: [], todos: [], gaps: [], hasActivity: true, collapsed: new Set(), focus: "input", input: "", cursor: 0,
    sel: 0, scroll: 0, runs: [], help: false, icons: UNICODE, canBack: false, now: Date.now(), day: p.today, ...p,
  };
}

// ── dates ───────────────────────────────────────────────────────────────────────────────────────
const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const parseDay = (d: string) => { const [y, m, dd] = d.split("-").map(Number); return new Date(y, m - 1, dd, 12); };
export const dayName = (d: string) => { const t = parseDay(d); return `${DOW[t.getDay()]} ${t.getDate()} ${MON[t.getMonth()]}`; };
export function relDay(day: string, today: string): string {
  const n = Math.round((parseDay(today).getTime() - parseDay(day).getTime()) / 86_400_000);
  return n === 0 ? "today" : n === 1 ? "yesterday" : n === -1 ? "tomorrow" : n > 0 ? `${n} days ago` : `in ${-n} days`;
}
const shortDay = (d: string) => (/^\d{4}-\d{2}-\d{2}$/.test(d) ? dayName(d).slice(4) : d);

// ── rows ────────────────────────────────────────────────────────────────────────────────────────
// Every row has the same shape on screen (herdr-plugins/UI.md, Rows):
//   col 0  selection bar ▌    col 1  marker (▾ ▸ • ☐ ☑ ~ ░; ascii "[ ]" is three wide)    then a space, then text
// Markers are padded to the widest marker of the icon set, so text starts in one column for every set.
// Nested list items shift marker and text right by two columns per level. Wrapped lines continue at the
// row's text column, so all sections line up.
export type Style = "normal" | "dim" | "bold" | "accent" | "err" | "link";
export type RowKind = "section" | "note" | "task" | "entry" | "gap" | "todo" | "scope" | "info" | "blank";
/** A wrapped paragraph of a row: text plus styled spans. `selectedOnly` parts show only on the selected row. */
export interface Part { text: string; style?: Style; spans?: [number, number, Style][]; selectedOnly?: boolean }
/** Where a checkbox lives, so Enter can check it off. file undefined: the note on screen. */
export interface TaskRef { file?: string; line: number; raw: string }
export interface Row {
  kind: RowKind;
  marker?: string;
  markerStyle?: Style;
  level?: number; // list nesting, two columns each
  parts: Part[];
  section?: string; // the section this row is in (title as in the file)
  line?: number; raw?: string; estimated?: boolean; // time entries
  gap?: [number, number];
  task?: TaskRef; done?: boolean; // checkboxes, in Notes and in Open todos
  scopeIndex?: number;
}
export const selectable = (r: Row) => r.kind !== "info" && r.kind !== "blank";
/** Columns before a row's text: bar, marker (padded to the set's widest), space. 3 for unicode and nerd. */
export const gutterOf = (ic: Icons) => 2 + markerWidth(ic);

const FIELD_RE = /\[([\w-]+)::\s*([^\]]*)\]/g;
const INLINE_RE = /\[\[([^\]|]+)(?:\|([^\]]+))?\]\]|`([^`]+)`/g;
/**
 * Markdown as shown: inline Dataview fields become their values, [[Page]] and [[Page|alias]] become the
 * name or alias (styled as a link), `code` loses its backticks, the ^auto- marker is hidden. Display only.
 */
export function inline(src: string): { text: string; spans: [number, number, Style][] } {
  src = stripMarker(src).replace(FIELD_RE, (_m, _k, v) => v.trim()).trimEnd();
  let text = "", last = 0;
  const spans: [number, number, Style][] = [];
  for (const m of src.matchAll(INLINE_RE)) {
    text += src.slice(last, m.index);
    const shown = m[3] ?? m[2] ?? m[1];
    if (m[3] === undefined) spans.push([text.length, text.length + shown.length, "link"]);
    text += shown;
    last = m.index! + m[0].length;
  }
  return { text: text + src.slice(last), spans };
}

const LIST_RE = /^(\s*)([-*+]|\d+[.)])\s+(?:\[([ xX])\]\s+)?(.*)$/;
const DONE_RE = /\s*✅\s*(\d{4}-\d{2}-\d{2})\s*$/;
/** Nesting level from leading whitespace: a tab, or two (or four) spaces per level. */
function levelOf(ws: string): number {
  const cols = [...ws].reduce((n, c) => n + (c === "\t" ? 4 : 1), 0);
  if (!cols) return 0;
  return Math.min(4, cols % 4 === 0 ? cols / 4 : Math.round(cols / 2));
}

function sectionIcon(title: string, ic: Icons) {
  return title === "Time" ? ic.time : title === "Open todos" ? ic.todo : ic.notes;
}

/** Total and the estimated part, from the entries in Time. */
export function totalSummary(md: string | undefined): { total: number; estimated: number } {
  let total = 0, estimated = 0;
  if (md === undefined) return { total, estimated };
  const l = layoutOf(md);
  const t = l.sections.find((s) => s.title === "Time");
  if (!t) return { total, estimated };
  for (const line of l.lines.slice(t.heading + 1, t.end)) {
    const e = parseTimeEntry(line);
    if (e) { total += e.minutes; if (e.auto) estimated += e.minutes; }
  }
  return { total, estimated };
}

/** Drops leading and trailing blank lines and squashes blank runs, keeping file indexes. */
function tidy(lines: { text: string; i: number }[]) {
  const out: { text: string; i: number }[] = [];
  for (const l of lines) {
    const blank = l.text.trim() === "";
    if (blank && (out.length === 0 || out[out.length - 1].text.trim() === "")) continue;
    out.push(l);
  }
  while (out.length && out[out.length - 1].text.trim() === "") out.pop();
  return out;
}

function header(title: string, collapsed: boolean, summary: string, ic: Icons): Row {
  const icon = sectionIcon(title, ic);
  const text = `${icon} ${title}${summary ? `  ${summary}` : ""}`;
  const a = icon.length + 1, b = a + title.length;
  return {
    kind: "section", section: title, marker: collapsed ? ic.closed : ic.open,
    parts: [{ text, spans: [[a, b, "bold"], [b, text.length, "dim"]] }],
  };
}
const info = (text: string, section?: string): Row => ({ kind: "info", section, parts: [{ text, style: "dim" }] });
const BLANK: Row = { kind: "blank", parts: [{ text: "" }] };
/** Body text plus a dim suffix (a date) that never wraps apart. */
function withSuffix(body: { text: string; spans: [number, number, Style][] }, suffix: string): Part {
  if (!suffix) return { text: body.text, spans: body.spans };
  const text = `${body.text}  ${suffix.replace(/ /g, "\u00a0")}`;
  return { text, spans: [...body.spans, [text.length - suffix.length, text.length, "dim"]] };
}

/** A note line. List items get a bullet or a checkbox marker; checkboxes can be checked off. */
function noteRow(line: string, i: number | undefined, section: string | undefined, ic: Icons): Row {
  const auto = isAuto(line);
  const m = line.match(LIST_RE);
  if (!m) return { kind: "note", section, parts: [{ ...inline(line.trim()), style: auto ? "dim" : "normal" }] };
  const level = levelOf(m[1]);
  if (m[3] !== undefined) {
    const done = m[3] !== " ";
    const date = m[4].match(DONE_RE)?.[1];
    const part = withSuffix(inline(m[4].replace(DONE_RE, "")), date ? shortDay(date) : "");
    return {
      kind: "task", section, level, marker: done ? ic.done : ic.todo, markerStyle: done ? "dim" : "normal", done,
      task: i === undefined ? undefined : { line: i, raw: line },
      parts: [{ ...part, style: done || auto ? "dim" : "normal" }],
    };
  }
  const numbered = /^\d/.test(m[2]);
  return {
    kind: "note", section, level, marker: numbered ? undefined : ic.bullet, markerStyle: "dim",
    parts: [{ ...inline(numbered ? `${m[2]} ${m[4]}` : m[4]), style: auto ? "dim" : "normal" }],
  };
}

/** One clock range as is; several as their span and a block count: "18:00-21:45 ·4". */
export function rangeSummary(ranges: string[], count = "·"): string {
  if (ranges.length <= 1) return ranges[0] ?? "";
  return `${ranges[0].split("-")[0]}-${ranges[ranges.length - 1].split("-")[1]}\u00a0${count}${ranges.length}`;
}
function entryRow(line: string, i: number, ic: Icons): Row {
  const e = parseTimeEntry(line)!;
  const dur = formatDuration(e.minutes).padEnd(6);
  const head = [dur, e.ticket, rangeSummary(e.ranges, ic.count)].filter(Boolean).join("  ");
  const style: Style = e.auto ? "dim" : "normal";
  const parts: Part[] = [{
    text: head, style,
    spans: e.ticket && !e.auto ? [[dur.length + 2, dur.length + 2 + e.ticket.length, "bold"]] : [],
  }];
  if (e.ranges.length > 1) parts.push({ text: e.ranges.join(", "), style: "dim", selectedOnly: true });
  if (e.text) parts.push({ ...inline(e.text), style });
  return {
    kind: "entry", section: "Time", marker: e.auto ? ic.estimate : undefined, markerStyle: "dim",
    parts, line: i, raw: line, estimated: e.auto,
  };
}

export function buildRows(s: State): Row[] {
  const ic = s.icons;
  if (!s.scope) {
    if (s.scopesError) return [info(s.scopesError), info("see the plugin README for the scopes.json format")];
    const rows: Row[] = [info(`no journal scope for ${s.cwd}, pick one`)];
    s.scopes.forEach((sc, k) => rows.push({ kind: "scope", scopeIndex: k, marker: `${k + 1}`, parts: [{ text: `${sc.title} (${sc.scope})` }] }));
    return rows;
  }
  const rows: Row[] = [];
  const isToday = s.day === s.today;
  // a day without a note still shows Time (for gaps) and Open todos (they come from other days)
  const md = s.md ?? "## Time\n## Open todos\n";
  const l = layoutOf(md);

  if (s.md === undefined) rows.push(info(isToday ? "nothing logged yet today, type above to start" : `no note for ${dayName(s.day)}`));
  // head: skip frontmatter and the "# " title (the header shows both); keep anything else
  let fm = l.lines[0] === "---";
  const head: { text: string; i: number }[] = [];
  for (let i = fm ? 1 : 0; i < l.headEnd; i++) {
    if (fm) { if (l.lines[i] === "---") fm = false; continue; }
    if (!l.lines[i].startsWith("# ")) head.push({ text: l.lines[i], i });
  }
  for (const h of tidy(head)) rows.push(h.text.trim() ? noteRow(h.text, h.i, undefined, ic) : BLANK);

  const sections = [...l.sections];
  if (!sections.some((x) => x.title === "Open todos")) sections.push({ title: "Open todos", heading: l.lines.length, end: l.lines.length });
  for (const sec of sections) {
    const collapsed = s.collapsed.has(sec.title);
    const body = tidy(l.lines.slice(sec.heading + 1, sec.end).map((text, k) => ({ text, i: sec.heading + 1 + k })));
    let summary = "";
    if (sec.title === "Time") {
      const t = totalSummary(s.md);
      summary = t.total ? `${formatDuration(t.total)}${t.estimated ? ` ~${formatDuration(t.estimated)}` : ""}` : "";
      if (s.gaps.length) summary += `${summary ? "  " : ""}${s.gaps.length} ${ic.gap}`;
    } else if (sec.title === "Open todos") summary = `${s.todos.length} ${ic.sep} all days`;
    else summary = `${body.filter((b) => b.text.trim()).length}`;
    if (rows.length) rows.push(BLANK);
    rows.push(header(sec.title, collapsed, summary, ic));
    if (collapsed) continue;
    const at = rows.length;

    if (sec.title === "Open todos") {
      let fence = false;
      for (const b of body) {
        if (b.text.startsWith("```")) { fence = !fence; continue; }
        if (!fence && b.text.trim()) rows.push(noteRow(b.text, b.i, sec.title, ic));
      }
      if (!s.todos.length) rows.push(info("no open todos", sec.title));
      for (const t of s.todos)
        rows.push({
          kind: "todo", section: sec.title, marker: ic.todo, task: { file: t.file, line: t.line, raw: t.raw },
          parts: [{ ...withSuffix(inline(t.text), shortDay(t.day)), style: t.auto ? "dim" : "normal" }],
        });
      continue;
    }
    for (const b of body) {
      if (sec.title === "Time" && TOTAL_RE.test(b.text)) continue; // shown in the header and the section title
      const e = sec.title === "Time" ? parseTimeEntry(b.text) : undefined;
      if (e) rows.push(entryRow(b.text, b.i, ic));
      else if (b.text.trim() === "") rows.push(BLANK);
      else rows.push(noteRow(b.text, b.i, sec.title, ic));
    }
    if (sec.title === "Time") {
      while (rows.length > at && rows[rows.length - 1].kind === "blank") rows.pop();
      for (const g of s.gaps) {
        const range = rangeLabel(g[0], g[1]);
        const text = `${range}  ${formatDuration((g[1] - g[0] + 1) * 15)}\u00a0unaccounted`;
        rows.push({ kind: "gap", section: "Time", gap: g, marker: ic.gap, parts: [{ text, spans: [[range.length, text.length, "dim"]] }] });
      }
      if (!s.hasActivity && isToday) rows.push(info("no activity log for today yet: gaps show once agents run with the auto-journal hooks", "Time"));
      else if (rows.length === at) rows.push(info("no time logged", "Time"));
    } else if (rows.length === at) rows.push(info("empty", sec.title));
  }
  return rows;
}

// ── frame ───────────────────────────────────────────────────────────────────────────────────────
const SGR: Record<Style, string> = { normal: "", dim: "2", bold: "1", accent: "36", err: "31", link: "4;36" };
const SEL = "7";
const paint = (text: string, codes: string) => (codes && text ? `\x1b[${codes}m${text}\x1b[0m` : text);
export const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");

interface Line { text: string; row: number }
/** Wraps a row into styled screen lines of exactly `width` columns, selection bar included. */
function layoutRow(r: Row, width: number, selected: boolean, ic: Icons): string[] {
  const out: string[] = [];
  const mw = markerWidth(ic), gutter = gutterOf(ic);
  const level = Math.min(r.level ?? 0, Math.max(0, Math.floor((width - gutter - 12) / 2)));
  const step = width < NARROW_COLS ? 1 : 2;
  const textCol = gutter + level * step;
  const sel = selected ? SEL : "";
  const bar = selected ? paint(ic.bar, SGR.accent) : " ";
  let first = true;
  for (const p of r.parts) {
    if (p.selectedOnly && !selected) continue;
    for (const [a, b] of wrapRanges(p.text, width - textCol, 0)) {
      // indentation, then the marker on the row's first line only
      const marker = first && r.marker
        ? paint(r.marker, [SGR[r.markerStyle ?? "normal"], sel].filter(Boolean).join(";")) + paint(" ".repeat(Math.max(0, mw - strWidth(r.marker))), sel)
        : paint(" ".repeat(mw), sel);
      const lead = paint(" ".repeat(level * step), sel) + marker + paint(" ", sel);
      first = false;
      let body = "", i = a;
      while (i < b) {
        const span = p.spans?.find(([x, y]) => i >= x && i < y);
        const end = span ? Math.min(b, span[1]) : Math.min(b, ...(p.spans ?? []).map(([x]) => x).filter((x) => x > i));
        const codes = [SGR[p.style ?? "normal"], span ? SGR[span[2]] : "", sel].filter(Boolean).join(";");
        body += paint(p.text.slice(i, end).replace(/\u00a0/g, " "), codes); // nbsp only steers wrapping
        i = end;
      }
      const fill = " ".repeat(Math.max(0, width - textCol - strWidth(p.text.slice(a, b))));
      out.push(bar + lead + body + paint(fill, sel));
    }
  }
  return out;
}

function bodyLines(s: State, rows: Row[], width: number): Line[] {
  const selRow = s.focus === "note" ? rows.indexOf(rows.filter(selectable)[s.sel]) : -1;
  const out: Line[] = [];
  rows.forEach((r, k) => { for (const t of layoutRow(r, width, k === selRow, s.icons)) out.push({ text: t, row: k }); });
  return out;
}

/** Input text wrapped by characters, so the cursor maps to a cell. Returns lines and the cursor cell. */
function inputLines(input: string, cursor: number, width: number): { lines: string[]; at: [number, number] } {
  const chars = [...input];
  const lines: string[] = [""];
  let col = 0, at: [number, number] = [0, 0];
  chars.forEach((c, k) => {
    if (k === cursor) at = [lines.length - 1, col];
    const w = charWidth(c);
    if (col + w > width) { lines.push(""); col = 0; if (k === cursor) at = [lines.length - 1, 0]; }
    lines[lines.length - 1] += c;
    col += w;
  });
  if (cursor >= chars.length) {
    if (col >= width) { lines.push(""); col = 0; }
    at = [lines.length - 1, col];
  }
  return { lines, at };
}

// footer hints: one fixed order, filtered per row type
type HintKey = "primary" | "c" | "adjust" | "C" | "fold" | "day" | "today" | "tab" | "back" | "close" | "help";
const HINT_ORDER: HintKey[] = ["primary", "c", "adjust", "C", "fold", "day", "today", "tab", "back", "close", "help"];
export function hints(s: State, row?: Row): string {
  if (!s.scope) return `1-9 pick${s.canBack ? "  esc back" : ""}  q close`;
  if (s.help) return "j k scroll  any key back";
  const ofs: Partial<Record<HintKey, string>> = {};
  if (s.focus === "input") {
    ofs.primary = "enter send";
    if (!s.input && s.runs.some((r) => r.status === "failed")) ofs.c = "up retry";
    ofs.tab = "tab list";
    if (s.canBack) ofs.back = "esc back";
    ofs.close = "ctrl+c close";
  } else {
    const primary: Partial<Record<RowKind, string>> = { section: "enter fold", gap: "enter fill", todo: "enter done", scope: "enter pick" };
    if (row?.kind === "entry" && row.estimated) ofs.primary = "enter confirm";
    else if (row?.kind === "task" && !row.done && row.task) ofs.primary = "enter done";
    else if (row && primary[row.kind]) ofs.primary = primary[row.kind];
    if (row?.kind === "entry") ofs.adjust = "+/- 15m";
    if (row?.section === "Time" && totalSummary(s.md).estimated > 0) ofs.C = "C all";
    if (row && row.kind !== "section") ofs.fold = "space fold";
    ofs.day = "[ ] day";
    if (s.day !== s.today) ofs.today = "t today";
    ofs.tab = "tab input";
    ofs.help = "? keys";
  }
  return HINT_ORDER.filter((k) => ofs[k]).map((k) => ofs[k]!).join("  ");
}
/** Fits hints into width by dropping from the end, but always keeps "? keys" when it was there. */
function fitHints(text: string, width: number): string {
  if (strWidth(text) <= width) return text;
  const parts = text.split("  ");
  const tail = parts[parts.length - 1] === "? keys" ? parts.pop()! : undefined;
  while (parts.length && strWidth([...parts, tail].filter(Boolean).join("  ")) > width) parts.pop();
  return clip([...parts, tail].filter(Boolean).join("  "), width);
}

export const HELP: [string, string][] = [
  ["esc", "back to the pane you came from (herdr only)"],
  ["q, ctrl+c", "close the view"],
  ["j k, up down", "move"],
  ["g G", "first, last"],
  ["pageup pagedown", "scroll"],
  ["enter", "main action: fold section, confirm estimate, fill gap, check off a task"],
  ["space", "fold the section you're in"],
  ["tab, i", "to the input box; tab or down from the input goes back to the list"],
  ["[ ]", "previous, next day"],
  ["t", "today"],
  ["r", "refresh now"],
  ["?", "all keys"],
  ["c", "confirm the estimate"],
  ["+ -", "one 15min slot more or less, which also confirms"],
  ["C", "confirm all estimates of the day"],
  ["up (input)", "bring back the last failed line"],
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

export interface Frame { lines: string[]; cursor?: [number, number] }

/** Rows above the body: header, input, runs, rule. */
function top(s: State, cols: number, rows = Infinity): { lines: string[]; cursor?: [number, number] } {
  const ic = s.icons;
  const out: string[] = [];
  const w = cols - 1;
  // header: every part is a list of shorter and shorter wordings; nothing wraps
  if (s.scope) {
    const isToday = s.day === s.today;
    const sep = ` ${ic.sep} `;
    const title = s.scope.title, long = dayName(s.day), short = long.slice(4);
    const lead = isToday ? " " : ` ${ic.past} `;
    const t = totalSummary(s.md);
    const conf = t.total - t.estimated;
    const est = t.estimated ? `${ic.estimate}${formatDuration(t.estimated)}` : "";
    const head = (text: string) => isToday ? text.replace(title, paint(title, "1")) : paint(pad(text, cols), "7");
    if (rows <= SHORT_ROWS) {
      // short screen: one line with scope, date and total
      const sum = t.total ? `${formatDuration(t.total)}${est ? ` ${est}` : ""}` : "";
      out.push(head(fitOne([[title, long, sum], [title, short, sum], [title, sum], [title]]
        .map((c) => lead + c.filter(Boolean).join(sep)), w)));
    } else {
      // another day than today: the whole line in reverse video, led by the "earlier" icon
      out.push(head(fitOne([[title, long, relDay(s.day, s.today)], [title, long], [title, short], [title]]
        .map((c) => lead + c.join(sep)), w)));
      const total = t.total === 0 ? [` ${ic.time} nothing logged`, ` ${ic.time} 0h`] : !t.estimated ? [` ${ic.time} ${formatDuration(t.total)} ${ic.ok}`] : [
        ` ${ic.time} ${formatDuration(t.total)}${sep}${formatDuration(conf)} ${ic.ok}${sep}${est} est.`,
        ` ${ic.time} ${formatDuration(t.total)}${sep}${est} est.`,
        ` ${ic.time} ${formatDuration(t.total)} ${est}`,
      ];
      out.push(paint(fitOne(total, w), t.estimated ? "" : "2"));
    }
  } else out.push(paint(" journal", "1"));

  // input
  const prompt = `${ic.prompt} `;
  const pw = strWidth(prompt);
  const active = s.focus === "input" && !!s.scope;
  let cursor: [number, number] | undefined;
  if (!s.input && s.scope) {
    const ph = s.day === s.today
      ? ["note, todo or 2h ABC-1 review", "note, todo or 2h ABC-1", "note or 2h ABC-1", "note or time"]
      : [`logs to today, not ${dayName(s.day)}`, "logs to today"];
    out.push(paint(prompt, active ? "1;36" : "2") + paint(fitOne(ph, cols - pw - 1), "2;3"));
    if (active) cursor = [out.length, pw + 1];
  } else {
    const { lines, at } = inputLines(s.input, s.cursor, cols - pw - 1);
    // a long input on a short screen: show a window of lines around the cursor
    const short = rows <= SHORT_ROWS;
    const fit = Math.max(1, rows - (short ? 1 : 2) - footerRows(rows) - out.length);
    const from = Math.max(0, Math.min(at[0] - fit + 1, lines.length - fit));
    const base = out.length;
    lines.slice(from, from + fit).forEach((l, k) =>
      out.push((k + from === 0 ? paint(prompt, active ? "1;36" : "2") : " ".repeat(pw)) + paint(l, active ? "" : "2")));
    if (active) cursor = [base + at[0] - from + 1, pw + at[1] + 1];
  }
  // runs; on a short screen (input, runs and a body line must fit) they collapse into one count line
  const live = s.runs.filter((x) => x.status !== "done");
  const runLines: string[] = [];
  for (const r of live) {
    const secs = Math.max(0, Math.round((s.now - r.started) / 1000));
    const text = r.status === "pending" ? `${ic.pending} ${r.text} ${ic.sep} ${secs}s` : `${ic.failed} ${r.text}`;
    for (const [a, b] of wrapRanges(text, w - 1, 2)) runLines.push(paint((a ? "   " : " ") + text.slice(a, b), r.status === "pending" ? "2" : "31"));
    if (r.status === "failed") for (const [a, b] of wrapRanges(r.detail ?? "", w - 3, 0)) runLines.push("   " + paint(r.detail!.slice(a, b), "2;31"));
  }
  const noRule = rows <= SHORT_ROWS;
  const room = rows - (noRule ? 1 : 2) - footerRows(rows) - out.length; // rule, one body line, footer
  if (runLines.length <= room) out.push(...runLines);
  else if (live.length && room >= 1) {
    const p = live.filter((r) => r.status === "pending").length, f = live.length - p;
    const text = [p && `${ic.pending} ${p} running`, f && `${ic.failed} ${f} failed`].filter(Boolean).join(` ${ic.sep} `);
    out.push(paint(clip(` ${text}`, cols), f ? "31" : "2"));
  }
  if (!noRule) out.push(paint(ic.rule.repeat(cols), "2"));
  return { lines: out, cursor };
}

export function bodyHeight(s: State, cols: number, rows: number) {
  cols = Math.min(cols, MAX_COLS);
  return Math.max(1, rows - top(s, cols, rows).lines.length - footerRows(rows));
}

/** Keeps the selected row inside the viewport. */
export function scrollToSelection(s: State, cols: number, rows: number): State {
  cols = Math.min(cols, MAX_COLS);
  const all = buildRows(s);
  const target = all.filter(selectable)[s.sel];
  if (!target) return s;
  const k = all.indexOf(target);
  const lines = bodyLines({ ...s, focus: "note" }, all, cols);
  const first = lines.findIndex((l) => l.row === k);
  let last = first;
  while (last + 1 < lines.length && lines[last + 1].row === k) last++;
  const h = bodyHeight(s, cols, rows);
  let scroll = s.scroll;
  if (first < scroll) scroll = first;
  if (last >= scroll + h) scroll = Math.min(first, last - h + 1);
  // show the section header of the first row in a section when it fits
  if (first === scroll && first > 0 && last - first + 2 <= h) {
    const prev = lines[first - 1];
    if (all[prev.row]?.kind === "section") scroll = first - 1;
  }
  return { ...s, scroll: Math.max(0, scroll) };
}

/** Draws the frame. Wider than MAX_COLS, the content stays an 80-column block on the left. */
export function render(s: State, cols: number, rows: number): Frame {
  cols = Math.min(cols, MAX_COLS);
  const t = top(s, cols, rows);
  const out = [...t.lines];
  const h = Math.max(1, rows - out.length - footerRows(rows));
  const all = buildRows(s);
  const selRow = all.filter(selectable)[s.sel];
  if (s.help) {
    const lines = helpLines(cols);
    const from = Math.min(s.helpScroll ?? 0, Math.max(0, lines.length - h));
    for (let r = 0; r < h; r++) out.push(lines[from + r] ?? "");
    const below = lines.length - from - h;
    if (below > 0) out[out.length - 1] = paint(` ${s.icons.more} ${below} more`, "2");
  } else {
    const lines = bodyLines(s, all, cols);
    const scroll = Math.min(s.scroll, Math.max(0, lines.length - h));
    for (let r = 0; r < h; r++) {
      const l = lines[scroll + r];
      out.push(l ? l.text : "");
    }
    const below = lines.length - scroll - h;
    if (below > 0) out[out.length - 1] = paint(` ${s.icons.more} ${below} more`, "2");
  }
  if (footerRows(rows)) out.push(s.message
    ? paint(clip(` ${s.message.text}`, cols), s.message.error ? "31" : "")
    : paint(" " + fitHints(hints(s, s.focus === "note" ? selRow : undefined), cols - 1), "2"));
  return { lines: out.slice(0, rows), cursor: s.help ? undefined : t.cursor };
}

// ── keys ────────────────────────────────────────────────────────────────────────────────────────
export type Key =
  | { name: "char"; ch: string }
  | { name: "enter" | "tab" | "backtab" | "escape" | "backspace" | "delete" | "up" | "down" | "left" | "right" | "home" | "end" | "pageup" | "pagedown" | "ctrl-c" | "ctrl-u" | "ctrl-w" | "ctrl-a" | "ctrl-e" };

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
      for (const [s, k] of seq) if (data.startsWith(s, i)) { if (k) keys.push(k); i += s.length; continue outer; }
      const m = data.slice(i).match(/^\x1b(\[[0-9;?]*[ -/]*[@-~]|O.)/);
      if (m) { i += m[0].length; continue; }
      keys.push({ name: "escape" });
      i++;
      continue;
    }
    const c = data[i];
    const code = c.charCodeAt(0);
    if (c === "\r" || c === "\n") keys.push({ name: "enter" });
    else if (c === "\t") keys.push({ name: "tab" });
    else if (code === 0x7f || code === 0x08) keys.push({ name: "backspace" });
    else if (code === 0x03) keys.push({ name: "ctrl-c" });
    else if (code === 0x15) keys.push({ name: "ctrl-u" });
    else if (code === 0x17) keys.push({ name: "ctrl-w" });
    else if (code === 0x01) keys.push({ name: "ctrl-a" });
    else if (code === 0x05) keys.push({ name: "ctrl-e" });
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
  | { type: "close" } // close the panel
  | { type: "back" } // focus the pane the user came from, panel stays
  | { type: "submit"; text: string }
  | { type: "recall" }
  | { type: "confirm"; line: number; raw: string }
  | { type: "adjust"; line: number; raw: string; slots: 1 | -1 }
  | { type: "confirmDay" }
  | { type: "check"; task: TaskRef }
  | { type: "refresh" }
  | { type: "collapsed" }
  | { type: "day" } // s.day changed: reload
  | { type: "pickScope"; index: number };

/** Applies a key. Returns the new state and at most one effect for the I/O layer. */
export function handleKey(s: State, k: Key, cols = 42, rows = 40): { state: State; effect?: Effect } {
  s = { ...s, message: undefined };
  if (k.name === "ctrl-c") return { state: s, effect: { type: "close" } };
  if (s.help) {
    const down = k.name === "down" || k.name === "pagedown" || (k.name === "char" && k.ch === "j");
    const up = k.name === "up" || k.name === "pageup" || (k.name === "char" && k.ch === "k");
    if (!down && !up) return { state: { ...s, help: false, helpScroll: 0 } };
    const h = bodyHeight(s, cols, rows), n = helpLines(Math.min(cols, MAX_COLS)).length;
    const page = k.name === "pageup" || k.name === "pagedown" ? Math.max(1, h - 1) : 1;
    return { state: { ...s, helpScroll: Math.max(0, Math.min(Math.max(0, n - h), (s.helpScroll ?? 0) + (down ? page : -page))) } };
  }
  // esc only where the host can move focus (the herdr TUI panel); elsewhere it does nothing
  if (k.name === "escape") return s.canBack ? { state: s, effect: { type: "back" } } : { state: s };
  if (!s.scope) {
    if (k.name === "char" && k.ch === "q") return { state: s, effect: { type: "close" } };
    if (k.name === "char" && /^[1-9]$/.test(k.ch) && +k.ch <= s.scopes.length)
      return { state: s, effect: { type: "pickScope", index: +k.ch - 1 } };
    return { state: s };
  }
  const page = Math.max(1, bodyHeight(s, cols, rows) - 2);
  if (k.name === "pageup") return { state: { ...s, scroll: Math.max(0, s.scroll - page) } };
  if (k.name === "pagedown") return { state: { ...s, scroll: s.scroll + page } };
  if (k.name === "tab" || k.name === "backtab") return { state: { ...s, focus: s.focus === "input" ? "note" : "input" } };
  return s.focus === "input" ? inputKey(s, k) : noteKey(s, k);
}

function inputKey(s: State, k: Key): { state: State; effect?: Effect } {
  const c = [...s.input];
  const set = (input: string[], cursor: number) => ({ state: { ...s, input: input.join(""), cursor } });
  switch (k.name) {
    case "char": {
      const ins = [...k.ch.replace(/[\r\n\t]+/g, " ")];
      return set([...c.slice(0, s.cursor), ...ins, ...c.slice(s.cursor)], s.cursor + ins.length);
    }
    case "backspace": return s.cursor ? set([...c.slice(0, s.cursor - 1), ...c.slice(s.cursor)], s.cursor - 1) : { state: s };
    case "delete": return set([...c.slice(0, s.cursor), ...c.slice(s.cursor + 1)], s.cursor);
    case "left": return { state: { ...s, cursor: Math.max(0, s.cursor - 1) } };
    case "right": return { state: { ...s, cursor: Math.min(c.length, s.cursor + 1) } };
    case "home": case "ctrl-a": return { state: { ...s, cursor: 0 } };
    case "end": case "ctrl-e": return { state: { ...s, cursor: c.length } };
    case "ctrl-u": return set([], 0);
    case "ctrl-w": {
      let i = s.cursor;
      while (i > 0 && c[i - 1] === " ") i--;
      while (i > 0 && c[i - 1] !== " ") i--;
      return set([...c.slice(0, i), ...c.slice(s.cursor)], i);
    }
    case "up": return s.input ? { state: s } : { state: s, effect: { type: "recall" } };
    case "down": return { state: { ...s, focus: "note" } };
    case "enter": {
      const text = s.input.trim();
      if (!text) return { state: s };
      return { state: { ...s, input: "", cursor: 0 }, effect: { type: "submit", text } };
    }
  }
  return { state: s };
}

function noteKey(s: State, k: Key): { state: State; effect?: Effect } {
  const all = buildRows(s);
  const sel = all.filter(selectable);
  const n = sel.length;
  const cur = sel[Math.min(s.sel, n - 1)];
  const move = (to: number) => ({ state: { ...s, sel: n ? Math.max(0, Math.min(n - 1, to)) : 0 } });
  const ch = k.name === "char" ? k.ch : "";
  const toggle = (title: string, state: State) => {
    const collapsed = new Set(state.collapsed);
    collapsed.has(title) ? collapsed.delete(title) : collapsed.add(title);
    const next = { ...state, collapsed };
    // keep the selection on the section header
    const idx = buildRows(next).filter(selectable).findIndex((r) => r.kind === "section" && r.section === title);
    return { state: { ...next, sel: Math.max(0, idx) }, effect: { type: "collapsed" } as Effect };
  };
  const day = (d: string) => ({ state: { ...s, day: d, sel: 0, scroll: 0 }, effect: { type: "day" } as Effect });
  if (k.name === "down" || ch === "j") return move(s.sel + 1);
  if (k.name === "up" || ch === "k") return move(s.sel - 1);
  if (k.name === "home" || ch === "g") return move(0);
  if (k.name === "end" || ch === "G") return move(n - 1);
  if (ch === "i" || ch === "/") return { state: { ...s, focus: "input" } };
  if (ch === "q") return { state: s, effect: { type: "close" } };
  if (ch === "?") return { state: { ...s, help: true } };
  if (ch === "r") return { state: s, effect: { type: "refresh" } };
  if (ch === "[") return day(shiftDay(s.day, -1));
  if (ch === "]") return day(shiftDay(s.day, 1));
  if (ch === "t") return s.day === s.today ? { state: s } : day(s.today);
  if (ch === "C") return { state: s, effect: { type: "confirmDay" } };
  if (!cur) return { state: s };
  if (ch === " ") return cur.section ? toggle(cur.section, s) : { state: s };
  if (k.name === "enter") {
    switch (cur.kind) {
      case "section": return toggle(cur.section!, s);
      case "gap": {
        const input = `${rangeLabel(cur.gap![0], cur.gap![1])} `;
        if (s.day !== s.today) return { state: { ...s, message: { text: "gaps can only be filled for today: the input logs to today", error: true } } };
        return { state: { ...s, focus: "input", input, cursor: [...input].length } };
      }
      case "entry": return cur.estimated ? { state: s, effect: { type: "confirm", line: cur.line!, raw: cur.raw! } } : { state: { ...s, message: { text: "already confirmed" } } };
      case "todo": return { state: s, effect: { type: "check", task: cur.task! } };
      case "task":
        if (cur.done) return { state: { ...s, message: { text: "already done" } } };
        return cur.task ? { state: s, effect: { type: "check", task: cur.task } } : { state: s };
      case "scope": return { state: s, effect: { type: "pickScope", index: cur.scopeIndex! } };
      case "note": return { state: { ...s, message: { text: "notes have no action here: edit them in Obsidian" } } };
    }
    return { state: s };
  }
  if (cur.kind === "entry") {
    if (ch === "c") return cur.estimated
      ? { state: s, effect: { type: "confirm", line: cur.line!, raw: cur.raw! } }
      : { state: { ...s, message: { text: "already confirmed" } } };
    if (ch === "+" || ch === "=") return { state: s, effect: { type: "adjust", line: cur.line!, raw: cur.raw!, slots: 1 } };
    if (ch === "-" || ch === "_") return { state: s, effect: { type: "adjust", line: cur.line!, raw: cur.raw!, slots: -1 } };
  }
  return { state: s };
}

/** After a reload the selectable list can shift; keep the selection in range. */
export function clampSelection(s: State): State {
  const n = buildRows(s).filter(selectable).length;
  return { ...s, sel: Math.max(0, Math.min(s.sel, n - 1)) };
}
