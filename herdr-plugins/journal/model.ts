// Non-UI logic of the popup: note structure, time entry edits, gaps, open todos, input runs.
// Everything here is pure or touches only paths passed in, so it is testable against temp dirs.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { spawn } from "node:child_process";
import {
  type Activity, buildGrid, dayOf, formatDuration, isAuto, parseTimeEntry, SKIP_ENV, SLOT_MIN, stripMarker,
  TOTAL_RE, totalLine,
} from "./format.ts";

// ── note structure ──────────────────────────────────────────────────────────────────────────────
/** A "## " section with the file line indexes of its heading and body (body = heading+1 .. end-1). */
export interface Section { title: string; heading: number; end: number }
export interface Layout { lines: string[]; headEnd: number; sections: Section[] }

/** Same splitting rules as parseNote in format.ts, but keeps line indexes so edits can be exact. */
export function layoutOf(md: string): Layout {
  const lines = md.split("\n");
  const sections: Section[] = [];
  let fence = false;
  lines.forEach((line, i) => {
    if (line.startsWith("```")) fence = !fence;
    if (!fence && line.startsWith("## ")) {
      if (sections.length) sections[sections.length - 1].end = i;
      sections.push({ title: line.slice(3).trim(), heading: i, end: lines.length });
    }
  });
  return { lines, headEnd: sections.length ? sections[0].heading : lines.length, sections };
}
export const timeSection = (l: Layout) => l.sections.find((s) => s.title === "Time");

// ── time entry edits: plain file edits, Total kept correct ─────────────────────────────────────
export type EditResult = { md: string; message: string } | { error: string };

/** Rewrites (or inserts) the **Total** line of the Time section from its entries. */
export function recomputeTotal(md: string): string {
  const l = layoutOf(md);
  const t = timeSection(l);
  if (!t) return md;
  const body = l.lines.slice(t.heading + 1, t.end);
  const total = totalLine(body);
  const at = body.findIndex((x) => TOTAL_RE.test(x));
  const lines = [...l.lines];
  if (at >= 0) lines[t.heading + 1 + at] = total;
  else {
    let last = t.heading;
    body.forEach((x, k) => { if (x.trim() !== "") last = t.heading + 1 + k; });
    lines.splice(last + 1, 0, "", total);
  }
  return lines.join("\n");
}

function entryAt(md: string, index: number, expected: string): { lines: string[]; error?: string } {
  const lines = md.split("\n");
  if (lines[index] !== expected) return { lines, error: "the entry changed on disk, reloaded: try again" };
  const t = timeSection(layoutOf(md));
  if (!t || index <= t.heading || index >= t.end || !parseTimeEntry(expected))
    return { lines, error: "not a time entry" };
  return { lines };
}

/** Strips the ^auto- marker, which makes the entry mine. */
export function confirmEntry(md: string, index: number, expected: string): EditResult {
  const { lines, error } = entryAt(md, index, expected);
  if (error) return { error };
  if (!isAuto(expected)) return { error: "already confirmed" };
  lines[index] = stripMarker(expected);
  return { md: recomputeTotal(lines.join("\n")), message: "confirmed" };
}

const RANGE_RE = /(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})/;
const toMin = (h: string, m: string) => parseInt(h, 10) * 60 + parseInt(m, 10);
const clock = (min: number) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
function rangeMinutes(r: string): number {
  const m = r.match(RANGE_RE)!;
  return toMin(m[3], m[4]) - toMin(m[1], m[2]);
}

/**
 * Adds or removes one 15-minute slot, which also confirms the entry. When the entry's clock ranges add up to
 * its duration, the end of the last range moves with it (a range shrunk to nothing is dropped), so the
 * ranges keep telling the journaler which slots are taken.
 */
export function adjustEntry(md: string, index: number, expected: string, slots: 1 | -1): EditResult {
  const { lines, error } = entryAt(md, index, expected);
  if (error) return { error };
  const e = parseTimeEntry(expected)!;
  const minutes = e.minutes + slots * SLOT_MIN;
  if (minutes < SLOT_MIN) return { error: "already at 15min: delete the entry in Obsidian if it's wrong" };
  let line = stripMarker(expected).replace(/\[duration::\s*[^\]]+\]/, `[duration:: ${formatDuration(minutes)}]`);
  const sum = e.ranges.reduce((a, r) => a + rangeMinutes(r), 0);
  if (e.ranges.length && sum === e.minutes) {
    // locate the ranges in order, so a clock time in the free text is never mistaken for one
    let from = 0, pos = -1;
    for (const r of e.ranges) { pos = line.indexOf(r, from); from = pos + r.length; }
    const last = e.ranges[e.ranges.length - 1];
    const m = last.match(RANGE_RE)!;
    const start = toMin(m[1], m[2]), end = toMin(m[3], m[4]) + slots * SLOT_MIN;
    if (pos >= 0 && end <= 24 * 60) {
      if (end > start) line = line.slice(0, pos) + `${m[1]}:${m[2]}-${clock(end)}` + line.slice(pos + last.length);
      else {
        // drop the emptied range plus its separator (", " before it, or the space after a lone range)
        const before = line.slice(0, pos).replace(/,\s*$/, "");
        const after = line.slice(pos + last.length);
        line = e.ranges.length > 1 ? before + after : before + after.replace(/^\s+/, "");
      }
    }
  }
  lines[index] = line;
  return { md: recomputeTotal(lines.join("\n")), message: `${formatDuration(minutes)}, confirmed` };
}

/** Confirms every estimated entry of the day. */
export function confirmDay(md: string): EditResult {
  const l = layoutOf(md);
  const t = timeSection(l);
  if (!t) return { error: "no Time section" };
  let n = 0;
  const lines = [...l.lines];
  for (let i = t.heading + 1; i < t.end; i++)
    if (parseTimeEntry(lines[i])?.auto) { lines[i] = stripMarker(lines[i]); n++; }
  if (n === 0) return { error: "nothing estimated on this day" };
  return { md: recomputeTotal(lines.join("\n")), message: `confirmed ${n} ${n === 1 ? "entry" : "entries"}` };
}

/** Atomic write (temp file + rename in the same folder), only if the file still holds `before`. */
export function writeIfUnchanged(path: string, before: string, after: string): boolean {
  const now = existsSync(path) ? readFileSync(path, "utf8") : "";
  if (now !== before) return false;
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.tmp`);
  writeFileSync(tmp, after);
  renameSync(tmp, path);
  return true;
}

// ── gaps ────────────────────────────────────────────────────────────────────────────────────────
export function readActivity(path: string): Activity[] {
  if (!existsSync(path)) return [];
  const out: Activity[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* a half-written line: skip */ }
  }
  return out;
}

/** Slots covered by clock ranges in any time entry of the note. */
export function coveredSlots(md: string): Set<number> {
  const covered = new Set<number>();
  const l = layoutOf(md);
  const t = timeSection(l);
  if (!t) return covered;
  for (const line of l.lines.slice(t.heading + 1, t.end))
    for (const r of parseTimeEntry(line)?.ranges ?? []) {
      const m = r.match(RANGE_RE)!;
      for (let s = toMin(m[1], m[2]); s < toMin(m[3], m[4]); s += SLOT_MIN) covered.add(Math.floor(s / SLOT_MIN));
    }
  return covered;
}

/** Unaccounted gaps: the grid's gaps minus slots a time entry already covers, as inclusive slot runs. */
export function unaccountedGaps(events: Activity[], md: string, day: string): [number, number][] {
  const today = events.filter((e) => dayOfIso(e.ts) === day);
  const covered = coveredSlots(md);
  const out: [number, number][] = [];
  for (const [a, b] of buildGrid(today).gaps) {
    let start = -1;
    for (let s = a; s <= b + 1; s++) {
      const free = s <= b && !covered.has(s);
      if (free && start < 0) start = s;
      if (!free && start >= 0) { out.push([start, s - 1]); start = -1; }
    }
  }
  return out;
}
const dayOfIso = (ts: string) => dayOf(new Date(ts));

// ── open todos ──────────────────────────────────────────────────────────────────────────────────
/** An unchecked task somewhere in the scope's Journal folder. file is absolute; line its index there. */
export interface Todo { day: string; text: string; auto: boolean; file: string; line: number; raw: string }
const TODO_RE = /^\s*[-*+]\s\[ \]\s+(.*)$/;

/** What the Open todos Dataview query (TASK FROM journalDir WHERE !completed) shows: newest file first. */
export function scanTodos(journalDir: string): Todo[] {
  if (!existsSync(journalDir)) return [];
  const files = (readdirSync(journalDir, { recursive: true }) as string[])
    .filter((f) => f.endsWith(".md"))
    .sort((a, b) => basename(b).localeCompare(basename(a)));
  const out: Todo[] = [];
  for (const f of files) {
    let fence = false;
    const file = join(journalDir, f);
    const day = basename(f).replace(/-daily\.md$/, "").replace(/\.md$/, "");
    readFileSync(file, "utf8").split("\n").forEach((line, i) => {
      if (line.startsWith("```")) fence = !fence;
      const m = !fence && line.match(TODO_RE);
      if (m) out.push({ day, text: stripMarker(m[1]).trim(), auto: isAuto(line), file, line: i, raw: line });
    });
  }
  return out;
}

/** `- [ ] x ^auto-ab12` becomes `- [x] x ✅ 2026-12-20`: checked the way the Obsidian Tasks plugin does it. */
export function checkTodo(md: string, index: number, expected: string, today: string): EditResult {
  const lines = md.split("\n");
  if (lines[index] !== expected) return { error: "the task changed on disk, reloaded: try again" };
  if (!TODO_RE.test(expected)) return { error: "not an open task" };
  lines[index] = stripMarker(expected).replace(/\[ \]/, "[x]").trimEnd() + ` ✅ ${today}`;
  return { md: lines.join("\n"), message: "done" };
}

/** The day before or after a YYYY-MM-DD day. */
export function shiftDay(day: string, by: number): string {
  const [y, m, d] = day.split("-").map(Number);
  const t = new Date(y, m - 1, d + by, 12);
  return dayOf(t);
}

// ── input runs: AUTO_JOURNAL_SKIP=1 claude -p "/journal <scope> <text>" ─────────────────────────
// Each run is a set of files in <stateDir>/runs: <id>.json (meta), <id>.log (output), <id>.exit (status,
// written when claude exits). The run is detached, so it survives the popup closing, and a reopened popup
// still sees it.
export interface Run { id: string; text: string; started: number; pid?: number; status: "pending" | "done" | "failed"; detail?: string }

export function startRun(o: { runsDir: string; scope: string; text: string; cwd: string; bin?: string; now?: number }): Run {
  mkdirSync(o.runsDir, { recursive: true });
  const started = o.now ?? Date.now();
  const id = `${started}-${Math.random().toString(36).slice(2, 6)}`;
  const base = join(o.runsDir, id);
  const prompt = `/journal ${o.scope} ${o.text}`;
  const bin = o.bin ?? process.env.AUTO_JOURNAL_CLAUDE ?? "claude";
  // sh records the exit status in a file, because nobody may be around to wait() for it
  const child = spawn("sh", ["-c", `"$0" -p "$1" --model sonnet --permission-mode acceptEdits >"$2.log" 2>&1; echo $? >"$2.exit"`,
    bin, prompt, base], {
    cwd: existsSync(o.cwd) ? o.cwd : undefined, detached: true, stdio: "ignore",
    env: { ...process.env, [SKIP_ENV]: "1" },
  });
  child.on("error", () => writeFileSync(`${base}.exit`, "127\n"));
  child.unref();
  const run: Run = { id, text: o.text, started, pid: child.pid, status: "pending" };
  writeFileSync(`${base}.json`, JSON.stringify({ id, text: o.text, started, pid: child.pid }));
  return run;
}

const alive = (pid?: number) => {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
};
const tail = (s: string) => s.trim().split("\n").filter(Boolean).at(-1)?.slice(0, 200) ?? "";

export function loadRuns(runsDir: string): Run[] {
  if (!existsSync(runsDir)) return [];
  const runs: Run[] = [];
  for (const f of readdirSync(runsDir).filter((x) => x.endsWith(".json")).sort()) {
    const base = join(runsDir, f.slice(0, -5));
    let meta: Run;
    try { meta = JSON.parse(readFileSync(join(runsDir, f), "utf8")); } catch { continue; }
    const exit = existsSync(`${base}.exit`) ? readFileSync(`${base}.exit`, "utf8").trim() : undefined;
    const log = existsSync(`${base}.log`) ? readFileSync(`${base}.log`, "utf8") : "";
    if (exit === "0") runs.push({ ...meta, status: "done" });
    else if (exit === "127")
      runs.push({ ...meta, status: "failed", detail: "claude not found on PATH (set AUTO_JOURNAL_CLAUDE)" });
    else if (exit !== undefined)
      runs.push({ ...meta, status: "failed", detail: `exit ${exit}${tail(log) ? `: ${tail(log)}` : ""}` });
    else if (alive(meta.pid)) runs.push({ ...meta, status: "pending" });
    else runs.push({ ...meta, status: "failed", detail: "the run disappeared without an exit status" });
  }
  return runs;
}
export function forgetRun(runsDir: string, id: string) {
  for (const ext of [".json", ".log", ".exit"]) rmSync(join(runsDir, id + ext), { force: true });
}

// ── picked scope, per folder ────────────────────────────────────────────────────────────────────
// A folder outside every scope's code dirs asks which scope to show. The answer is kept, so closing and
// reopening the panel there doesn't ask again. { [cwd]: scope id }
export function loadPicked(path: string, cwd: string): string | undefined {
  try { const v = JSON.parse(readFileSync(path, "utf8"))[cwd]; return typeof v === "string" ? v : undefined; } catch { return undefined; }
}
export function savePicked(path: string, cwd: string, scope: string) {
  let all: Record<string, string> = {};
  try { all = JSON.parse(readFileSync(path, "utf8")); } catch { /* first save */ }
  all[cwd] = scope;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(all, null, 2));
}

// ── collapse state, per scope ───────────────────────────────────────────────────────────────────
export function loadCollapsed(path: string, scope: string): Set<string> {
  try { return new Set(JSON.parse(readFileSync(path, "utf8"))[scope] ?? []); } catch { return new Set(); }
}
export function saveCollapsed(path: string, scope: string, collapsed: Set<string>) {
  let all: Record<string, string[]> = {};
  try { all = JSON.parse(readFileSync(path, "utf8")); } catch { /* first save */ }
  all[scope] = [...collapsed];
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(all, null, 2));
}
