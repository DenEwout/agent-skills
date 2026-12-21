// Display width, wrapping, icons and the panel config. Pure. Copied from herdr-plugins/journal/text.ts; the
// icon sets add the stacks markers (up, stopped, needs, unknown).
import { readFileSync } from "node:fs";
import { join } from "node:path";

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
// Three sets (herdr-plugins/UI.md, Hosts and Icons). Row markers (folds, tasks, bullet, estimate, gap) may
// be wider than one column in a set (ascii "[ ]"); the view pads every marker to the widest one, so text
// still starts in one column.
export interface Icons {
  open: string; closed: string; notes: string; time: string; todo: string; done: string; gap: string;
  pending: string; failed: string; ok: string; prompt: string; past: string; bullet: string; estimate: string;
  bar: string; rule: string; sep: string; count: string; more: string;
  up: string; stopped: string; needs: string; unknown: string;
}
export const UNICODE: Icons = {
  open: "▾", closed: "▸", notes: "✎", time: "◷", todo: "☐", done: "☑", gap: "░", pending: "⟳", failed: "✗",
  ok: "✓", prompt: "›", past: "◂", bullet: "•", estimate: "~", bar: "▌", rule: "─", sep: "·", count: "·", more: "↓",
  up: "●", stopped: "○", needs: "◆", unknown: "◌",
};
// Nerd Font (v3) glyphs, Private Use Area: one column wide in a patched font.
export const NERD: Icons = {
  ...UNICODE,
  open: "\uf078", closed: "\uf054", notes: "\uf040", time: "\uf017", todo: "\uf096", done: "\uf046",
  pending: "\uf110", failed: "\uf00d", ok: "\uf00c", prompt: "\uf054", past: "\uf060",
  up: "\uf111", stopped: "\uf10c", needs: "\uf071", unknown: "\uf128",
};
// Plain ASCII for terminals or fonts that draw the others badly.
export const ASCII: Icons = {
  open: "v", closed: ">", notes: "=", time: "@", todo: "[ ]", done: "[x]", gap: "#", pending: "...",
  failed: "!", ok: "ok", prompt: ">", past: "<", bullet: "*", estimate: "~", bar: "|", rule: "-", sep: "-",
  count: "x", more: "+", up: "+", stopped: "o", needs: "!!", unknown: ".",
};
export const ICON_SETS = { unicode: UNICODE, nerd: NERD, ascii: ASCII } as const;
export type IconSet = keyof typeof ICON_SETS;
/** Columns the row marker takes in this set. */
export const markerWidth = (ic: Icons) =>
  Math.max(...[ic.open, ic.closed, ic.todo, ic.done, ic.bullet, ic.estimate, ic.gap].map(strWidth));

// ── config: <HERDR_PLUGIN_CONFIG_DIR>/config.toml ───────────────────────────────────────────────
export interface Config { icons: IconSet; width: number; widthPercent?: number } // widthPercent: share of the tab, wins over width
export const DEFAULT_CONFIG: Config = { icons: "unicode", width: 42 };

/** Reads the few `key = value` lines we support (a TOML subset). Unknown keys and bad values are ignored. */
export function parseConfig(src: string): { config: Config; warnings: string[] } {
  const config = { ...DEFAULT_CONFIG };
  const warnings: string[] = [];
  for (const raw of src.split("\n")) {
    const line = raw.replace(/#.*$/, "").trim();
    if (!line) continue;
    const m = line.match(/^([a-z_]+)\s*=\s*(.+)$/);
    if (!m) { warnings.push(`config: can't read "${line}"`); continue; }
    const v = m[2].trim().replace(/^"(.*)"$/, "$1");
    if (m[1] === "icons" && v in ICON_SETS) config.icons = v as IconSet;
    else if (m[1] === "width" && /^\d+$/.test(v) && +v >= 30 && +v <= 120) { config.width = +v; delete config.widthPercent; }
    else if (m[1] === "width" && /^([1-8]\d)%$/.test(v)) config.widthPercent = +v.slice(0, -1); // "33%": a share of the tab, 10 to 89
    else warnings.push(`config: ignored ${m[1]} = ${m[2]}`);
  }
  return { config, warnings };
}
export function loadConfig(dir: string | undefined): { config: Config; warnings: string[] } {
  if (!dir) return { config: { ...DEFAULT_CONFIG }, warnings: [] };
  try { return parseConfig(readFileSync(join(dir, "config.toml"), "utf8")); }
  catch { return { config: { ...DEFAULT_CONFIG }, warnings: [] }; }
}
