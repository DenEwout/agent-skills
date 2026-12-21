// Contract between the journaler (plugins/beta/journaler) and the herdr popup (herdr-plugins/journal).
// This file exists in BOTH directories and must stay byte-identical: each plugin is installed from its own
// subfolder, so they can't import a shared module. Change it in one place, copy it to the other.
// Spec: specs/auto-journal.md
import { homedir } from "node:os";
import { join } from "node:path";
import { existsSync, readFileSync } from "node:fs";

export const SLOT_MIN = 15;
export const DEBOUNCE_MIN = 15;
/** Set by the journaler and the popup's input box on their headless claude runs, so hooks ignore them. */
export const SKIP_ENV = "AUTO_JOURNAL_SKIP";

// ── scopes ──────────────────────────────────────────────────────────────────────────────────────
// ~/.config/auto-journal/scopes.json: [{ "scope": "acme", "codeDirs": ["~/code/acme"],
//   "vault": "~/vault", "journalDir": "Notes/Work/ACME/Journal", "title": "ACME" }]
// journalDir is vault-relative (it is also the FROM path of the Open todos Dataview query).
export interface Scope { scope: string; codeDirs: string[]; vault: string; journalDir: string; title: string }
export const CONFIG_PATH = join(homedir(), ".config", "auto-journal", "scopes.json");
export const STATE_DIR = join(homedir(), ".local", "state", "auto-journal");
export const expand = (p: string) => (p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(1)) : p);

export function loadScopes(): Scope[] {
  if (!existsSync(CONFIG_PATH)) return [];
  return JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
}
/** The scope whose codeDir (or vault journal dir) contains cwd; the longest match wins. */
export function scopeForCwd(cwd: string, scopes = loadScopes()): Scope | undefined {
  let best: Scope | undefined, len = -1;
  for (const s of scopes)
    for (const d of [...s.codeDirs, join(s.vault, s.journalDir)].map(expand))
      if ((cwd === d || cwd.startsWith(d + "/")) && d.length > len) { best = s; len = d.length; }
  return best;
}
/** Local date, YYYY-MM-DD. */
export const dayOf = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
export const notePath = (s: Scope, day: string) => join(expand(s.vault), s.journalDir, `${day}-daily.md`);
export const activityPath = (scope: string, day: string) => join(STATE_DIR, scope, `${day}.jsonl`);
export const lockPath = (scope: string) => join(STATE_DIR, scope, "journaler.lock");
/** JSON { finishedAt: ISO, transcriptOffsets: { [session_id]: byteOffset } } */
export const journalerStatePath = (scope: string) => join(STATE_DIR, scope, "journaler-state.json");

// ── activity log: one JSON object per line ──────────────────────────────────────────────────────
export interface Activity {
  ts: string; // ISO 8601 with offset
  event: "prompt" | "stop" | "end";
  session_id: string;
  cwd: string;
  branch?: string;
  transcript_path?: string;
}

// ── slots ───────────────────────────────────────────────────────────────────────────────────────
/** Slot index within the local day: 0 = 00:00-00:15 … 95 = 23:45-24:00. */
export const slotOf = (d: Date) => Math.floor((d.getHours() * 60 + d.getMinutes()) / SLOT_MIN);
export const slotLabel = (i: number) =>
  `${String(Math.floor((i * SLOT_MIN) / 60)).padStart(2, "0")}:${String((i * SLOT_MIN) % 60).padStart(2, "0")}`;
/** "09:00-10:30" for slots [from, to] inclusive. */
export const rangeLabel = (from: number, to: number) => `${slotLabel(from)}-${slotLabel(to + 1)}`;

export interface Grid { worked: Set<number>; gaps: [number, number][]; sessions: Map<number, Set<string>> }
/**
 * Worked = a slot with a prompt, or a single empty slot between two such slots.
 * Gap = a run of two or more empty slots between worked slots (inclusive slot indexes).
 */
export function buildGrid(events: Activity[]): Grid {
  const sessions = new Map<number, Set<string>>();
  for (const e of events) {
    if (e.event !== "prompt") continue;
    const i = slotOf(new Date(e.ts));
    if (!sessions.has(i)) sessions.set(i, new Set());
    sessions.get(i)!.add(e.session_id);
  }
  const hit = [...sessions.keys()].sort((a, b) => a - b);
  const worked = new Set(hit);
  const gaps: [number, number][] = [];
  for (let k = 1; k < hit.length; k++) {
    const empty = hit[k] - hit[k - 1] - 1;
    if (empty === 1) worked.add(hit[k] - 1);
    else if (empty >= 2) gaps.push([hit[k - 1] + 1, hit[k] - 1]);
  }
  return { worked, gaps, sessions };
}
/** A slot is open while it is the current slot or the one before it; older slots are frozen. */
export const isOpen = (slot: number, now: Date) => slot >= slotOf(now) - 1;

// ── daily note ──────────────────────────────────────────────────────────────────────────────────
export const SECTIONS = ["Notes", "Time", "Open todos"] as const;
/** Ownership marker: an Obsidian block id at the very end of a line the journaler wrote. */
export const MARKER_RE = /\s\^auto-[a-z0-9]{4,8}\s*$/;
export const isAuto = (line: string) => MARKER_RE.test(line);
export const stripMarker = (line: string) => line.replace(MARKER_RE, "");
export const newMarker = () => `^auto-${Math.random().toString(36).slice(2, 8).padEnd(6, "0")}`;

/** Minutes from "2h", "45min", "1h30", "1h30m", "0.5h". NaN if unparseable. */
export function parseDuration(s: string): number {
  const m = s.trim().match(/^(?:(\d+(?:[.,]\d+)?)h)?\s*(?:(\d+)\s*(?:m|min)?)?$/i);
  if (!m || (!m[1] && !m[2])) return NaN;
  return Math.round(parseFloat((m[1] ?? "0").replace(",", ".")) * 60) + parseInt(m[2] ?? "0", 10);
}
/** "45min", "2h", "1h30". */
export function formatDuration(min: number): string {
  const h = Math.floor(min / 60), m = min % 60;
  return h === 0 ? `${m}min` : m === 0 ? `${h}h` : `${h}h${String(m).padStart(2, "0")}`;
}

// Time entry, one bullet under "## Time":
//   - [duration:: 1h30] [ticket:: BILLING-2881] — 09:00-10:30 migration bug fix ^auto-a1b2c3
// [ticket:: …] is optional. Clock ranges are optional for my own lines, required for auto lines; several
// are comma separated ("09:00-10:30, 13:00-13:30"). The marker is present only on estimated entries.
export interface TimeEntry { minutes: number; ticket?: string; ranges: string[]; text: string; auto: boolean }
const RANGE = /\d{1,2}:\d{2}-\d{1,2}:\d{2}/g;
export function parseTimeEntry(line: string): TimeEntry | undefined {
  const d = line.match(/^\s*-\s.*\[duration::\s*([^\]]+)\]/);
  if (!d) return undefined;
  const minutes = parseDuration(d[1]);
  if (Number.isNaN(minutes)) return undefined;
  const body = stripMarker(line);
  const rest = body.replace(/^\s*-\s*/, "").replace(/\[(duration|ticket)::[^\]]*\]/g, "").replace(/^[\s—–-]+/, "");
  const ranges = rest.match(RANGE) ?? [];
  const text = rest.replace(/^(\s*\d{1,2}:\d{2}-\d{1,2}:\d{2}\s*,?)+/, "").replace(/^[\s—–-]+/, "").trim();
  return { minutes, ticket: body.match(/\[ticket::\s*([^\]]+)\]/)?.[1].trim(), ranges, text, auto: isAuto(line) };
}
export function formatTimeEntry(e: Omit<TimeEntry, "auto">, marker?: string): string {
  const head = `- [duration:: ${formatDuration(e.minutes)}]${e.ticket ? ` [ticket:: ${e.ticket}]` : ""} — `;
  const tail = [e.ranges.join(", "), e.text].filter(Boolean).join(" ");
  return head + tail + (marker ? ` ${marker}` : "");
}

/** `**Total: 6h15** (4h confirmed, ~2h15 estimated)`; the split is omitted when nothing is estimated. */
export const TOTAL_RE = /^\*\*Total:.*$/;
export function totalLine(timeLines: string[]): string {
  let confirmed = 0, estimated = 0;
  for (const l of timeLines) {
    const e = parseTimeEntry(l);
    if (e) e.auto ? (estimated += e.minutes) : (confirmed += e.minutes);
  }
  const all = `**Total: ${formatDuration(confirmed + estimated)}**`;
  return estimated === 0 ? all : `${all} (${formatDuration(confirmed)} confirmed, ~${formatDuration(estimated)} estimated)`;
}

export interface Note { head: string[]; sections: { title: string; lines: string[] }[] }
/** Splits on "## " headings. head = frontmatter and the "# " title; lines exclude the heading itself. */
export function parseNote(md: string): Note {
  const note: Note = { head: [], sections: [] };
  let fence = false;
  for (const line of md.split("\n")) {
    if (line.startsWith("```")) fence = !fence;
    if (!fence && line.startsWith("## ")) note.sections.push({ title: line.slice(3).trim(), lines: [] });
    else (note.sections.at(-1)?.lines ?? note.head).push(line);
  }
  return note;
}
export const renderNote = (n: Note) =>
  [...n.head, ...n.sections.flatMap((s) => [`## ${s.title}`, ...s.lines])].join("\n");

/** A new daily file. Keep in sync with plugins/beta/skills/journal/SKILL.md. */
export function emptyNote(s: Scope, day: string): string {
  return `---\ntype: daily\nscope: ${s.scope}\ndate: ${day}\n---\n\n# ${day} — ${s.title}\n\n## Notes\n\n## Time\n\n**Total: 0min**\n\n## Open todos\n\n\`\`\`dataview\nTASK\nFROM "${s.journalDir}"\nWHERE !completed\n\`\`\`\n`;
}

/**
 * The ownership rule, enforced in code: every unmarked line of `before` must survive in `after`, unchanged
 * and in the same relative order. Structural lines the script itself maintains (Total) are exempt.
 * Returns the first violated line, or undefined when the write is allowed.
 */
export function ownershipViolation(before: string, after: string): string | undefined {
  const mine = (md: string) => md.split("\n").filter((l) => l.trim() !== "" && !isAuto(l) && !TOTAL_RE.test(l));
  const a = mine(after);
  let j = 0;
  for (const line of mine(before)) {
    while (j < a.length && a[j] !== line) j++;
    if (j === a.length) return line;
    j++;
  }
  return undefined;
}
