// Display width, wrapping and icons. Pure. Width and wrap are copied from herdr-plugins/journal/text.ts.

// ── display width ───────────────────────────────────────────────────────────────────────────────
// Wide (2 columns): East Asian Wide/Fullwidth and emoji with default emoji presentation. Ambiguous-width
// characters (box drawing, ░, ▸) count as 1, which is what terminals do outside CJK locales.
const WIDE: [number, number][] = [
  [0x1100, 0x115f], [0x231a, 0x231b], [0x2329, 0x232a], [0x23e9, 0x23ec], [0x23f0, 0x23f0], [0x23f3, 0x23f3],
  [0x25fd, 0x25fe], [0x2614, 0x2615], [0x2648, 0x2653], [0x267f, 0x267f], [0x2693, 0x2693], [0x26a1, 0x26a1],
  [0x26aa, 0x26ab], [0x26bd, 0x26be], [0x26c4, 0x26c5], [0x26ce, 0x26ce], [0x26d4, 0x26d4], [0x26ea, 0x26ea],
  [0x26f2, 0x26f3], [0x26f5, 0x26f5], [0x26fa, 0x26fa], [0x26fd, 0x26fd], [0x2705, 0x2705], [0x270a, 0x270b],
  [0x2728, 0x2728], [0x274c, 0x274c], [0x274e, 0x274e], [0x2753, 0x2755], [0x2757, 0x2757], [0x2795, 0x2797],
  [0x27b0, 0x27b0], [0x27bf, 0x27bf], [0x2b1b, 0x2b1c], [0x2b50, 0x2b50], [0x2b55, 0x2b55], [0x2e80, 0x303e],
  [0x3041, 0x33ff], [0x3400, 0x4dbf], [0x4e00, 0x9fff], [0xa000, 0xa4cf], [0xac00, 0xd7a3], [0xf900, 0xfaff],
  [0xfe10, 0xfe19], [0xfe30, 0xfe6f], [0xff00, 0xff60], [0xffe0, 0xffe6], [0x1f000, 0x1faff], [0x20000, 0x3fffd],
];
const ZERO: [number, number][] = [[0x0300, 0x036f], [0x200b, 0x200f], [0x20d0, 0x20ff], [0xfe00, 0xfe0f], [0xfe20, 0xfe2f]];
const inRanges = (cp: number, r: [number, number][]) => {
  let lo = 0, hi = r.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cp < r[mid][0]) hi = mid - 1;
    else if (cp > r[mid][1]) lo = mid + 1;
    else return true;
  }
  return false;
};
export function charWidth(ch: string): number {
  const cp = ch.codePointAt(0)!;
  if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if (inRanges(cp, ZERO)) return 0;
  return inRanges(cp, WIDE) ? 2 : 1;
}
export const strWidth = (s: string) => [...s].reduce((w, c) => w + charWidth(c), 0);

/** Cuts to at most `w` columns. */
export function clip(s: string, w: number): string {
  let out = "", used = 0;
  for (const c of s) {
    const cw = charWidth(c);
    if (used + cw > w) break;
    out += c;
    used += cw;
  }
  return out;
}
export const pad = (s: string, w: number) => s + " ".repeat(Math.max(0, w - strWidth(s)));

/**
 * Word wrap. Returns [start, end) code-unit ranges into `text`, one per line, so callers can map styled
 * spans onto wrapped lines. Continuation lines are meant to be prefixed with `indent` spaces; their width
 * budget accounts for that. Words longer than a line are split. Nothing is dropped except the spaces at a break.
 */
export function wrapRanges(text: string, width: number, indent = 0): [number, number][] {
  width = Math.max(4, width);
  if (indent > width / 2) indent = Math.floor(width / 2);
  const out: [number, number][] = [];
  let start = 0;
  let first = true;
  while (start < text.length || out.length === 0) {
    const budget = first ? width : width - indent;
    let used = 0, i = start, lastSpace = -1;
    while (i < text.length) {
      const ch = String.fromCodePoint(text.codePointAt(i)!);
      const cw = charWidth(ch);
      if (used + cw > budget) break;
      if (ch === " ") lastSpace = i;
      used += cw;
      i += ch.length;
    }
    if (i >= text.length) { out.push([start, text.length]); break; }
    let end = text[i] === " " ? i : lastSpace > start ? lastSpace : i;
    if (end === start) end = start + String.fromCodePoint(text.codePointAt(start)!).length; // budget < one glyph
    let lineEnd = end;
    while (lineEnd > start && text[lineEnd - 1] === " ") lineEnd--;
    out.push([start, lineEnd]);
    start = end;
    while (text[start] === " ") start++;
    first = false;
    if (start >= text.length) break;
  }
  return out;
}
/** Plain wrapped lines with the continuation indent applied. */
export const wrap = (text: string, width: number, indent = 0) =>
  wrapRanges(text, width, indent).map(([a, b], k) => (k ? " ".repeat(Math.min(indent, Math.floor(Math.max(4, width) / 2))) : "") + text.slice(a, b));


// ── icons ───────────────────────────────────────────────────────────────────────────────────────
// Three sets (herdr-plugins/UI.md, Hosts and Icons). Shared meanings use the journal's glyphs in every set
// (herdr-plugins/journal/text.ts): open task [ ], done [x], pending ..., ok, failed !, bar, rule, sep, more.
// Row markers may be wider than one column in a set (ascii "[ ]"); the view pads every marker to the widest
// one (markerWidth), so text still starts in one column. Keys are written as text, not glyphs. Stale rows
// are dim and get no icon of their own.
export interface Icons {
  open: string; closed: string; // section folded or not
  review: string; mention: string; mine: string; // section icons
  new: string; queued: string; running: string; ready: string; waiting: string; failed: string; posted: string;
  rereview: string; ok: string; back: string;
  spin: string; // frames of the running marker, one character each
  bar: string; rule: string; divider: string; sep: string; to: string; more: string; // frame: selection bar, header rule, separator, branch arrow, "more"
}
export const UNICODE: Icons = {
  open: "▾", closed: "▸", review: "⚑", mention: "@", mine: "⑂",
  new: "☐", queued: "◦", running: "⟳", ready: "✓", waiting: "◆", failed: "✗", posted: "☑",
  rereview: "↻", ok: "✓", back: "◂", spin: "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏",
  bar: "▌", rule: "─", divider: "┄", sep: "·", to: "→", more: "↓",
};
// Nerd Font (v3) glyphs, Private Use Area: one column wide in a patched font.
export const NERD: Icons = {
  ...UNICODE,
  open: "\uf078", closed: "\uf054", review: "\uf024", mention: "\uf1fa", mine: "\uf126",
  new: "\uf096", queued: "\uf252", running: "\uf110", ready: "\uf00c", waiting: "\uf128", failed: "\uf00d", posted: "\uf046",
  rereview: "\uf021", ok: "\uf00c", back: "\uf060",
};
// Plain ASCII for terminals or fonts that draw the others badly.
export const ASCII: Icons = {
  open: "v", closed: ">", review: "R", mention: "@", mine: "Y",
  new: "[ ]", queued: "o", running: "...", ready: "ok", waiting: "?", failed: "!", posted: "[x]",
  rereview: "r", ok: "ok", back: "<", spin: "|/-\\",
  bar: "|", rule: "-", divider: ".", sep: "-", to: "->", more: "+",
};
export const ICON_SETS = { unicode: UNICODE, nerd: NERD, ascii: ASCII } as const;
export type IconSet = keyof typeof ICON_SETS;
/** Columns the row marker takes in this set: section folds and every row status. */
export const markerWidth = (ic: Icons) =>
  Math.max(...[ic.open, ic.closed, ic.mention, ic.new, ic.queued, ic.running, ic.ready, ic.waiting, ic.failed, ic.posted, ic.rereview].map(strWidth));
