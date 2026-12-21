// The journaler (specs/auto-journal.md): the only automatic writer of the daily note.
//
//   node run.ts --scope acme [--final] [--day YYYY-MM-DD] [--dry-run]
//   node run.ts --cwd ~/IdeaProjects/acme/billing
//
// Reads the activity of all sessions in the scope, the transcript deltas since the last run and today's
// note, asks Sonnet (headless `claude -p`) which ticket or task each open worked slot belongs to and what is
// worth a note, then writes the note. The script, not the model, decides durations, Total and ownership.
//
// Env: AUTO_JOURNAL_CLAUDE overrides the claude command (tests use a fake). HOME moves the config and
// state dirs, since format.ts derives them from the home directory.
import { spawn, spawnSync } from "node:child_process";
import {
  closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type Activity, type Grid, type Note, type Scope, SKIP_ENV, SLOT_MIN, STATE_DIR, TOTAL_RE, buildGrid, dayOf,
  emptyNote, formatTimeEntry, isAuto, isOpen, journalerStatePath, loadScopes, lockPath, newMarker, notePath,
  ownershipViolation, parseNote, parseTimeEntry, rangeLabel, renderNote, scopeForCwd, slotLabel, slotOf, stripMarker,
  totalLine, activityPath,
} from "./format.ts";

// ── state ───────────────────────────────────────────────────────────────────────────────────────
export interface State {
  finishedAt?: string;
  transcriptOffsets: Record<string, number>;
  /** Slots the model said were already covered by one of my entries without a clock range. */
  skipped?: Record<string, number[]>;
}
export function loadState(scope: string): State {
  try {
    const s = JSON.parse(readFileSync(journalerStatePath(scope), "utf8"));
    return { transcriptOffsets: {}, ...s };
  } catch {
    return { transcriptOffsets: {} };
  }
}
function saveState(scope: string, s: State) {
  atomicWrite(journalerStatePath(scope), JSON.stringify(s, null, 2) + "\n");
}
function atomicWrite(path: string, content: string) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.tmp`);
  writeFileSync(tmp, content);
  renameSync(tmp, path);
}

export function readActivity(scope: string, day: string): Activity[] {
  const p = activityPath(scope, day);
  if (!existsSync(p)) return [];
  const out: Activity[] = [];
  for (const l of readFileSync(p, "utf8").split("\n")) {
    if (!l.trim()) continue;
    try { out.push(JSON.parse(l)); } catch { /* torn line */ }
  }
  return out;
}

// ── transcripts ─────────────────────────────────────────────────────────────────────────────────
export interface Turn { ts: Date; role: "user" | "assistant" | "tool"; text: string }
const clip = (s: string, n: number) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
};
function toolSummary(name: string, input: any): string {
  const arg = input?.command ?? input?.file_path ?? input?.pattern ?? input?.url ?? input?.description ??
    input?.prompt ?? input?.skill ?? "";
  return `${name}${arg ? ` ${String(arg)}` : ""}`;
}
/** Parses complete JSONL lines from `offset`. Returns the turns and the offset after the last full line. */
export function readDelta(path: string, offset: number): { turns: Turn[]; end: number } {
  if (!path || !existsSync(path)) return { turns: [], end: offset };
  const size = statSync(path).size;
  if (size < offset) offset = 0; // rewritten
  if (size === offset) return { turns: [], end: offset };
  const buf = Buffer.alloc(size - offset);
  const fd = openSync(path, "r");
  try { readSync(fd, buf, 0, buf.length, offset); } finally { closeSync(fd); }
  const lastNl = buf.lastIndexOf(0x0a);
  if (lastNl < 0) return { turns: [], end: offset };
  const turns: Turn[] = [];
  for (const line of buf.subarray(0, lastNl).toString("utf8").split("\n")) {
    let e: any;
    try { e = JSON.parse(line); } catch { continue; }
    if (!e?.timestamp || e.isSidechain || e.isMeta) continue;
    const ts = new Date(e.timestamp);
    const c = e.message?.content;
    if (e.type === "user") {
      const texts = typeof c === "string" ? [c] : Array.isArray(c) ? c.filter((b: any) => b?.type === "text").map((b: any) => b.text) : [];
      for (const t of texts) {
        if (/^\s*<(local-command|command-|system-reminder|task-notification)/.test(t)) continue;
        if (t.trim()) turns.push({ ts, role: "user", text: clip(t, 800) });
      }
    } else if (e.type === "assistant" && Array.isArray(c)) {
      for (const b of c) {
        if (b?.type === "text" && b.text?.trim()) turns.push({ ts, role: "assistant", text: clip(b.text, 500) });
        else if (b?.type === "tool_use") turns.push({ ts, role: "tool", text: clip(toolSummary(b.name, b.input), 160) });
      }
    }
  }
  return { turns, end: offset + lastNl + 1 };
}
const hhmm = (d: Date) => `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
/** Renders one session's turns, keeping the most recent part when it exceeds `max` characters. */
export function renderTurns(turns: Turn[], max = 15_000): string {
  const lines = turns.map((t) => `${hhmm(t.ts)} ${t.role}: ${t.text}`);
  let out: string[] = [], len = 0;
  for (let i = lines.length - 1; i >= 0 && len + lines[i].length < max; i--) { out.unshift(lines[i]); len += lines[i].length + 1; }
  if (out.length < lines.length) out.unshift(`(… ${lines.length - out.length} earlier lines omitted)`);
  return out.join("\n");
}

// ── slots and time entries ──────────────────────────────────────────────────────────────────────
const TICKET_RE = /[A-Z][A-Z0-9]+-\d+/;
const ID_RE = /\^(auto-[a-z0-9]{4,8})\s*$/;
export const markerId = (line: string) => line.match(ID_RE)?.[1];
export function labelToSlot(label: string): number | undefined {
  const m = label.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return undefined;
  const min = +m[1] * 60 + +m[2];
  return min % SLOT_MIN === 0 && min < 24 * 60 ? min / SLOT_MIN : undefined;
}
/** "09:00-10:30" → slots 36..41. Ranges not on the slot grid are widened to the slots they touch. */
export function rangesToSlots(ranges: string[]): number[] {
  const out = new Set<number>();
  for (const r of ranges) {
    const m = r.match(/^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/);
    if (!m) continue;
    const from = +m[1] * 60 + +m[2], to = +m[3] * 60 + +m[4];
    for (let s = Math.floor(from / SLOT_MIN); s * SLOT_MIN < to; s++) out.add(s);
  }
  return [...out].sort((a, b) => a - b);
}
export function slotsToRanges(slots: number[]): string[] {
  const s = [...new Set(slots)].sort((a, b) => a - b);
  const out: string[] = [];
  for (let i = 0; i < s.length; ) {
    let j = i;
    while (j + 1 < s.length && s[j + 1] === s[j] + 1) j++;
    out.push(rangeLabel(s[i], s[j]));
    i = j + 1;
  }
  return out;
}

export interface AutoEntry { id: string; ticket?: string; text: string; slots: number[] }
export interface TimePlan {
  /** Estimated entries with only their frozen slots left; open slots are up for reassignment. */
  auto: AutoEntry[];
  /** My own entries (unmarked) as they appear. */
  mine: string[];
  confirmed: Set<number>;
  toAssign: number[];
}
export function planTime(timeLines: string[], grid: Grid, now: Date, skipped: number[] = []): TimePlan {
  const auto: AutoEntry[] = [], mine: string[] = [], confirmed = new Set<number>(), frozen = new Set<number>();
  for (const l of timeLines) {
    const e = parseTimeEntry(l);
    if (!e) continue;
    if (!e.auto) { mine.push(l); rangesToSlots(e.ranges).forEach((s) => confirmed.add(s)); continue; }
    const id = markerId(l);
    if (!id) continue;
    const kept = rangesToSlots(e.ranges).filter((s) => !isOpen(s, now) && !confirmed.has(s) && !frozen.has(s));
    kept.forEach((s) => frozen.add(s));
    auto.push({ id, ticket: e.ticket, text: e.text, slots: kept });
  }
  // A confirmed entry may sit below an estimated one: drop slots it took over.
  for (const a of auto) a.slots = a.slots.filter((s) => !confirmed.has(s));
  const skip = new Set(skipped.filter((s) => !isOpen(s, now)));
  const toAssign = [...grid.worked].filter((s) => !confirmed.has(s) && !frozen.has(s) && !skip.has(s)).sort((a, b) => a - b);
  return { auto, mine, confirmed, toAssign };
}

export interface TimeAnswer { id?: string | null; ticket?: string | null; text?: string; slots?: string[] }
/** Applies the model's slot assignment. Durations come from slot counts only. */
export function applyTime(
  timeLines: string[], plan: TimePlan, answer: TimeAnswer[] = [], skipAnswer: string[] = [], taken = new Set<string>(),
): { lines: string[]; skipped: number[]; unassigned: number[] } {
  const open = new Set(plan.toAssign), used = new Set<number>();
  const byId = new Map(plan.auto.map((a) => [a.id, { ...a, slots: [...a.slots] }]));
  const fresh: AutoEntry[] = [];
  for (const a of answer) {
    const slots = (a.slots ?? []).map(labelToSlot).filter((s): s is number => s !== undefined && open.has(s) && !used.has(s));
    slots.forEach((s) => used.add(s));
    const existing = a.id ? byId.get(a.id.replace(/^\^/, "")) : undefined;
    const ticket = a.ticket && TICKET_RE.test(a.ticket) ? a.ticket.match(TICKET_RE)![0] : undefined;
    const text = tidyTimeText(a.text ?? "", ticket ?? existing?.ticket);
    if (existing) {
      existing.slots.push(...slots);
      if (text) existing.text = text;
      if (a.ticket !== undefined) existing.ticket = ticket;
    } else if (slots.length) {
      fresh.push({ id: uniqueId(taken), ticket, text: text || "work", slots });
    }
  }
  const skipped = skipAnswer.map(labelToSlot).filter((s): s is number => s !== undefined && open.has(s) && !used.has(s));
  skipped.forEach((s) => used.add(s));
  const all = [...byId.values(), ...fresh];
  smoothSlots(all, open);
  for (const e of all) e.text = tidyTimeText(e.text, e.ticket) || "work";
  const entries = all.filter((e) => e.slots.length).sort((a, b) => Math.min(...a.slots) - Math.min(...b.slots));
  const autoLines = entries.map((e) => formatTimeEntry(
    { minutes: e.slots.length * SLOT_MIN, ticket: e.ticket, ranges: slotsToRanges(e.slots), text: e.text }, `^${e.id}`));
  const keep = timeLines.filter((l) => !isAuto(l) && !TOTAL_RE.test(l));
  while (keep.length && !keep[0].trim()) keep.shift();
  while (keep.length && !keep.at(-1)!.trim()) keep.pop();
  const body = [...keep, ...autoLines];
  const lines = ["", ...body, ...(body.length ? [""] : []), totalLine(body), ""];
  return { lines, skipped, unassigned: plan.toAssign.filter((s) => !used.has(s)) };
}
const MARKERISH = /\s*\^auto-[a-z0-9]*\s*/g;

/**
 * Deterministic post-pass against fragmented timesheets: a lone open slot sitting between two slots of the same
 * estimated entry goes to that entry, unless the lone slot's own entry has a different ticket. Only slots in
 * `open` (this run's assignable slots) move; frozen and confirmed slots never do.
 */
export function smoothSlots(entries: AutoEntry[], open: Set<number>): void {
  const owner = new Map<number, AutoEntry>();
  for (const e of entries) for (const s of e.slots) owner.set(s, e);
  for (const s of [...owner.keys()].sort((a, b) => a - b)) {
    if (!open.has(s)) continue;
    const mine = owner.get(s)!, prev = owner.get(s - 1), next = owner.get(s + 1);
    if (!prev || prev !== next || prev === mine) continue;
    if (mine.ticket && mine.ticket !== prev.ticket) continue;
    owner.set(s, prev);
  }
  for (const e of entries) e.slots = [];
  for (const [s, e] of owner) e.slots.push(s);
  for (const e of entries) e.slots.sort((a, b) => a - b);
}
/** Time description in the user's style: short, lowercase start, no trailing period, no repeated ticket key. */
export function tidyTimeText(text: string, ticket?: string): string {
  let t = text.replace(MARKERISH, " ").replace(/\s+/g, " ").trim();
  if (ticket) {
    const k = ticket.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    t = t.replace(new RegExp(`\\(?\\b${k}\\b\\)?\\s*[:,-]?\\s*`, "g"), " ").replace(/\s+/g, " ").trim();
    t = t.replace(/[.;:,\s]+$/, "").replace(/\s+(for|on|in|of)$/i, "").replace(/^(for|on|in|of)\s+/i, "");
  }
  t = t.replace(/[.;:,\s]+$/, "");
  // "Fix the bug" -> "fix the bug"; keeps acronyms (DOCS) and mixed case (GeoJSON).
  t = t.replace(/^([A-Z])([a-z]+)\b/, (_, a, b) => a.toLowerCase() + b);
  return clip(t, 80);
}
function uniqueId(taken: Set<string>): string {
  for (;;) {
    const id = newMarker().slice(1);
    if (!taken.has(id)) { taken.add(id); return id; }
  }
}
export const idsIn = (md: string) => new Set(md.split("\n").map(markerId).filter((x): x is string => !!x));

// ── notes ───────────────────────────────────────────────────────────────────────────────────────
const CHECKED = /^\s*[-*]\s\[[xX]\]/;
/** Open tasks are top-level bullets directly under Notes, never nested. */
const topTask = (l: string) => l.replace(/^\s+([-*] \[ \] )/, "$1");
/**
 * Turns the model's Notes lines into the new section: my lines stay as they are, known auto lines keep their
 * id, everything else gets a fresh marker. Returns undefined (with a reason) when the result would break the
 * ownership rule; the caller then falls back to appending.
 */
export function applyNotes(oldLines: string[], answer: string[], taken: Set<string>): { lines: string[]; error?: string } {
  const mineSet = new Set(oldLines.filter((l) => l.trim() && !isAuto(l)));
  const oldAuto = new Set(oldLines.filter(isAuto).map(markerId));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of answer) {
    const line = String(raw).replace(/\s+$/, "");
    if (!line.trim()) { if (out.length && out.at(-1) !== "") out.push(""); continue; }
    const id = markerId(line);
    if (id && oldAuto.has(id) && !seen.has(id)) { seen.add(id); out.push(topTask(line)); continue; }
    if (!isAuto(line) && mineSet.has(line)) { out.push(line); continue; }
    const body = stripMarker(line).replace(MARKERISH, " ").replace(/\s+$/, "");
    if (!body.trim()) continue;
    out.push(`${topTask(body)} ^${uniqueId(taken)}`);
  }
  const lines = normalizeSection(out);
  const before = oldLines.join("\n"), after = lines.join("\n");
  const v = ownershipViolation(before, after);
  if (v !== undefined) return { lines, error: `would change my line: ${v}` };
  const keptChecked = new Set(lines);
  const lost = oldLines.find((l) => isAuto(l) && CHECKED.test(l) && !keptChecked.has(l));
  if (lost) return { lines, error: `would change a checked task: ${lost}` };
  return { lines };
}
/** Safe fallback: keep the old section and append only the model's new lines. */
export function appendNotes(oldLines: string[], answer: string[], taken: Set<string>): string[] {
  const known = new Set(oldLines.map((l) => stripMarker(l).trim()));
  const add = answer
    .map((l) => stripMarker(String(l)).replace(MARKERISH, " ").replace(/\s+$/, ""))
    .filter((l) => l.trim() && !known.has(l.trim()))
    .map((l) => `${l} ^${uniqueId(taken)}`);
  const base = [...oldLines];
  while (base.length && !base.at(-1)!.trim()) base.pop();
  return normalizeSection([...base, ...add]);
}
function normalizeSection(lines: string[]): string[] {
  const out = [...lines];
  while (out.length && !out[0].trim()) out.shift();
  while (out.length && !out.at(-1)!.trim()) out.pop();
  return out.length ? ["", ...out, ""] : [""];
}

// ── prompt ──────────────────────────────────────────────────────────────────────────────────────
export interface SessionInfo { id: string; short: string; cwd: string; branch?: string; transcript?: string; turns: Turn[] }
export const SYSTEM_PROMPT = `You keep a consultant's daily work log. You run unattended every 15 minutes while they work with \
coding agents. Each run you get the slots of the day that still need a ticket or task, the sessions behind them, \
what happened in those sessions since the last run, and the note as it is now.

Reply with exactly one JSON object and nothing else (no prose, no code fence):
{"time": [{"id": "auto-xxxxxx" or null, "ticket": "KEY-123" or null, "text": "...", "slots": ["09:00", "09:15"]}],
 "skip": ["HH:MM"],
 "notes": ["line", ...] or null}

TIME
- Assign every slot listed under "Slots to assign" to exactly one entry. You decide what a slot was spent on, never how \
long anything took: duration is computed from the number of slots.
- Reuse an estimated entry by its id when a slot continues that work. Otherwise use id null for a new entry.
- One entry per ticket or distinct task. ticket: the Jira-style key from the branch or transcript, else null.
- text: 2 to 6 words, in the note's language, written like the person's own entries: lowercase start, no trailing \
period, no ticket key (it is already in ticket), no times or durations. Examples: "migration bug fix", "review of the \
export PR", "call with [[Sam]] about prod access".
- Several sessions in one slot: the slot goes to the work the person was steering most in that slot (most prompts, \
most substantive). Parallel sessions never add up: one slot, one entry.
- Keep ranges contiguous: this is a timesheet. Within one uninterrupted stretch of slots, give the stretch to the task \
the person was mainly steering; don't alternate single slots between entries. A lone slot between two slots of the \
same entry belongs to that entry unless it was clearly spent on other work with its own ticket. Prefer few entries \
with few ranges.
- "(bridged)" slots had no prompts; they are reading or thinking time. Give them to the neighbouring work.
- Put a slot in "skip" only when one of the person's own Time entries without a clock range clearly already covers it.

NOTES
- "notes" is the complete new content of the "## Notes" section, one array item per line, or null to leave it as is. \
Use null when nothing new is worth keeping.
- Lines ending in "^auto-..." are yours: you may rewrite, merge or delete them. Keep the ^auto id when you edit such a line.
- Every other line is the person's own. Copy it verbatim, in the same order. Never change, move or drop it.
- New lines: write them without an ^auto id.
- Notes are findings, root causes, decisions, blockers and people. Terse: one line per finding, flat bullets (nest \
only when a point truly belongs under another). \
[[Wiki-link]] people and proper-noun entities; leave Jira keys and URLs inline. Don't restate time entries: "reviewed a \
PR" is time, not a note. Skip trivia: tool calls, routine edits, agent chatter.
- A task "- [ ] ..." only for something explicitly left for the person (the human) to do. No suggestions, no agent \
follow-ups, nothing an agent will do itself. Tasks are top-level bullets directly under Notes, never nested.
- Never edit, uncheck or remove a checked "- [x]" line.
- Write in the language of the existing note; English when it has none.`;

export function buildPrompt(scope: Scope, day: string, note: Note, plan: TimePlan, grid: Grid, sessions: SessionInfo[]): string {
  const notes = note.sections.find((s) => s.title === "Notes")?.lines ?? [];
  const legend = new Map(sessions.map((s) => [s.id, s.short]));
  const slots = plan.toAssign.map((s) => {
    const who = [...(grid.sessions.get(s) ?? [])].map((id) => legend.get(id) ?? id.slice(0, 8));
    return `${slotLabel(s)} ${who.length ? who.join(", ") : "(bridged)"}`;
  });
  const out: string[] = [`Scope: ${scope.title} (${scope.scope}). Day: ${day}.`, ""];
  out.push("## Slots to assign", ...(slots.length ? slots : ["(none)"]), "");
  out.push("## Estimated entries (yours; frozen slots stay, new slots may be added)");
  out.push(...(plan.auto.length ? plan.auto.map((a) =>
    `- id ${a.id}: ticket ${a.ticket ?? "none"}, "${a.text}", frozen ${slotsToRanges(a.slots).join(", ") || "-"}`) : ["(none)"]), "");
  out.push("## The person's own time entries (confirmed)", ...(plan.mine.length ? plan.mine : ["(none)"]), "");
  out.push("## Sessions");
  for (const s of sessions) {
    const ticket = s.branch?.match(TICKET_RE)?.[0];
    out.push(`### ${s.short}: repo ${basename(s.cwd)}, branch ${s.branch ?? "-"}${ticket ? `, ticket ${ticket}` : ""}`);
    out.push(s.turns.length ? renderTurns(s.turns) : "(no new transcript)", "");
  }
  const body = normalizeSection(notes).slice(1, -1);
  out.push("## Current Notes section", "```", ...(body.length ? body : ["(empty)"]), "```");
  return out.join("\n");
}

// ── claude ──────────────────────────────────────────────────────────────────────────────────────
export interface Answer { time?: TimeAnswer[]; skip?: string[]; notes?: string[] | null }
export function parseAnswer(text: string): Answer {
  let t = text.trim();
  try {
    const outer = JSON.parse(t);
    if (outer && typeof outer.result === "string") {
      if (outer.is_error) throw new Error(`claude error: ${outer.result}`);
      t = outer.result;
    } else if (outer && typeof outer === "object" && !Array.isArray(outer)) return outer;
  } catch (e) {
    if (String(e).includes("claude error")) throw e;
  }
  const a = t.indexOf("{"), b = t.lastIndexOf("}");
  if (a < 0 || b < a) throw new Error(`no JSON in answer: ${clip(t, 200)}`);
  return JSON.parse(t.slice(a, b + 1));
}
function runClaude(prompt: string, cwd: string): Promise<string> {
  const cmd = process.env.AUTO_JOURNAL_CLAUDE || "claude";
  const args = ["-p", "--model", "sonnet", "--output-format", "json", "--tools", "", "--strict-mcp-config",
    "--no-session-persistence", "--system-prompt", SYSTEM_PROMPT];
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env: { ...process.env, [SKIP_ENV]: "1" }, stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "";
    const timer = setTimeout(() => child.kill("SIGTERM"), 5 * 60_000);
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (err += c));
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (code) => {
      clearTimeout(timer);
      code === 0 ? resolve(out) : reject(new Error(`claude exited ${code}: ${clip(err || out, 300)}`));
    });
    child.stdin.end(prompt);
  });
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function askClaude(prompt: string, cwd: string): Promise<Answer> {
  const waits = (process.env.AUTO_JOURNAL_RETRY_WAITS ?? "0,10,30,60").split(",").map((x) => Number(x) * 1000);
  let last: unknown;
  for (const w of waits) {
    if (last !== undefined) { log(`retrying in ${w / 1000}s after: ${last}`); await sleep(w); }
    try {
      const out = await runClaude(prompt, cwd);
      const meta = (() => { try { return JSON.parse(out); } catch { return {}; } })();
      if (meta.total_cost_usd !== undefined) log(`sonnet: ${prompt.length} chars in, $${Number(meta.total_cost_usd).toFixed(4)}, ${meta.duration_ms ?? "?"}ms`);
      return parseAnswer(out);
    } catch (e) { last = e; }
  }
  throw last;
}

// ── one day ─────────────────────────────────────────────────────────────────────────────────────
export interface DayResult { day: string; wrote: boolean; reason: string }

/**
 * Applies both passes on top of `text`, the note as it is on disk right now. Pure apart from new ids, so it
 * can be re-run when the note changed while Sonnet was thinking (the popup and Obsidian don't take the lock).
 */
export function composeNote(
  text: string, grid: Grid, now: Date, skipped: number[] | undefined, answer: Answer | undefined,
): { after: string; skipped: number[]; messages: string[] } | { error: string } {
  const note = parseNote(text);
  const time = note.sections.find((s) => s.title === "Time");
  const notesSec = note.sections.find((s) => s.title === "Notes");
  if (!time || !notesSec) return { error: "note lacks ## Notes or ## Time; not touching it" };
  const messages: string[] = [];
  const taken = idsIn(text);
  const plan = planTime(time.lines, grid, now, skipped);
  const t = applyTime(time.lines, plan, Array.isArray(answer?.time) ? answer!.time : [], Array.isArray(answer?.skip) ? answer!.skip : [], taken);
  time.lines = t.lines;
  if (answer && t.unassigned.length) messages.push(`model left ${t.unassigned.map(slotLabel).join(", ")} unassigned; next run retries`);
  if (Array.isArray(answer?.notes)) {
    const lines = answer!.notes!.map(String);
    const r = applyNotes(notesSec.lines, lines, taken);
    if (r.error) {
      messages.push(`notes rejected (${r.error}); appending new lines only`);
      notesSec.lines = appendNotes(notesSec.lines, lines, taken);
    } else notesSec.lines = r.lines;
  }
  return { after: renderNote(note), skipped: t.skipped, messages };
}

/**
 * Writes the note: re-reads it right before writing, re-applies the answer on top of what is there now,
 * checks ownership against that current content, and renames only if the file is still unchanged.
 */
export function commitNote(
  path: string, initial: string, compose: (current: string) => ReturnType<typeof composeNote>, hooks: { beforeRename?: () => void } = {},
): { wrote: boolean; reason: string; skipped?: number[] } {
  const read = () => (existsSync(path) ? readFileSync(path, "utf8") : undefined);
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = read();
    const base = current ?? initial;
    const c = compose(base);
    if ("error" in c) return { wrote: false, reason: c.error };
    c.messages.forEach((m) => log(m));
    const v = ownershipViolation(base, c.after);
    if (v !== undefined) return { wrote: false, reason: `ownership check failed, not writing: ${v}` };
    if (c.after === base && current !== undefined) return { wrote: false, reason: "no change", skipped: c.skipped };
    hooks.beforeRename?.();
    if (read() !== current) { log(`${basename(path)} changed while writing; re-applying`); continue; }
    atomicWrite(path, c.after);
    return { wrote: true, reason: attempt ? "updated after re-applying on a changed note" : "updated", skipped: c.skipped };
  }
  return { wrote: false, reason: "note kept changing; dropped this run's write" };
}

export async function journalDay(
  scope: Scope, day: string, now: Date, state: State, turnsBySession: Map<string, Turn[]>,
  opts: { dryRun?: boolean; beforeRename?: () => void } = {},
): Promise<DayResult> {
  const events = readActivity(scope.scope, day);
  const grid = buildGrid(events);
  const path = notePath(scope, day);
  const exists = existsSync(path);
  const initial = emptyNote(scope, day);
  const snapshot = exists ? readFileSync(path, "utf8") : initial;
  const note = parseNote(snapshot);
  const time = note.sections.find((s) => s.title === "Time");
  if (!time || !note.sections.some((s) => s.title === "Notes")) return { day, wrote: false, reason: "note lacks ## Notes or ## Time; not touching it" };

  const plan = planTime(time.lines, grid, now, state.skipped?.[day]);
  const sessions: SessionInfo[] = [];
  const seen = new Map<string, Activity>();
  for (const e of events) seen.set(e.session_id, { ...seen.get(e.session_id), ...e, transcript_path: e.transcript_path ?? seen.get(e.session_id)?.transcript_path });
  let n = 0;
  for (const [id, e] of seen) {
    const turns = (turnsBySession.get(id) ?? []).filter((t) => dayOf(t.ts) === day);
    sessions.push({ id, short: `s${++n}`, cwd: e.cwd, branch: e.branch, transcript: e.transcript_path, turns });
  }
  const hasTurns = sessions.some((s) => s.turns.length);
  let answer: Answer | undefined;
  if (!plan.toAssign.length && !hasTurns) {
    // Nothing new: no model call, only keep Total right.
    if (!exists) return { day, wrote: false, reason: "no activity" };
  } else {
    const prompt = buildPrompt(scope, day, note, plan, grid, sessions);
    if (opts.dryRun) { process.stdout.write(`${SYSTEM_PROMPT}\n\n----\n${prompt}\n`); return { day, wrote: false, reason: "dry run" }; }
    answer = await askClaude(prompt, join(STATE_DIR, scope.scope));
  }
  if (opts.dryRun) return { day, wrote: false, reason: "dry run" };
  const r = commitNote(path, initial, (cur) => composeNote(cur, grid, now, state.skipped?.[day], answer), opts);
  if (r.skipped?.length) state.skipped = { ...state.skipped, [day]: [...new Set([...(state.skipped?.[day] ?? []), ...r.skipped])] };
  return { day, ...r };
}

// ── run ─────────────────────────────────────────────────────────────────────────────────────────
/** Which Herdr front end started this run (set by the activity hook): "herdr", "hc", or empty when run by hand. */
const HOST = process.env.AUTO_JOURNAL_HOST ?? "";
const log = (m: string) => process.stderr.write(`${new Date().toISOString()} journaler: ${m}\n`);
const endOfDay = (day: string) => { const [y, m, d] = day.split("-").map(Number); return new Date(y, m - 1, d, 23, 59, 59, 999); };
const prevDay = (day: string) => { const [y, m, d] = day.split("-").map(Number); return dayOf(new Date(y, m - 1, d - 1, 12)); };

export async function run(scope: Scope, opts: { now?: Date; day?: string; dryRun?: boolean } = {}): Promise<DayResult[]> {
  const now = opts.now ?? new Date();
  const state = loadState(scope.scope);
  const today = dayOf(now);
  const days = opts.day ? [opts.day] : [prevDay(today), today];

  // Read transcript deltas once for every session seen on these days; a session spanning midnight is split
  // by turn timestamp, so each day only sees its own part.
  const sessions = new Map<string, string>();
  for (const d of days) for (const e of readActivity(scope.scope, d)) if (e.transcript_path) sessions.set(e.session_id, e.transcript_path);
  const turnsBySession = new Map<string, Turn[]>(), ends: Record<string, number> = {};
  for (const [id, p] of sessions) {
    const r = readDelta(p, state.transcriptOffsets[id] ?? 0);
    turnsBySession.set(id, r.turns);
    ends[id] = r.end;
  }

  const results: DayResult[] = [];
  let ok = true;
  for (const d of days) {
    const isPast = d < today;
    if (isPast && !opts.day) {
      // Yesterday only matters when it still has something the last run didn't see.
      const since = state.finishedAt ? new Date(state.finishedAt) : new Date(0);
      const fresh = readActivity(scope.scope, d).some((e) => new Date(e.ts) > since) ||
        [...turnsBySession.values()].some((ts) => ts.some((t) => dayOf(t.ts) === d));
      if (!fresh) continue;
    }
    try {
      const r = await journalDay(scope, d, isPast ? endOfDay(d) : now, state, turnsBySession, opts);
      results.push(r);
      log(`${scope.scope} ${d}: ${r.wrote ? "wrote" : "skipped"} (${r.reason})${HOST ? ` [host ${HOST}]` : ""}`);
      if (!r.wrote && /kept changing|ownership|failed/.test(r.reason)) ok = false;
    } catch (e) {
      ok = false;
      results.push({ day: d, wrote: false, reason: `failed: ${e}` });
      log(`${scope.scope} ${d}: failed: ${e}`);
    }
  }
  if (!opts.dryRun) {
    // Only advance the transcript offsets when every day landed, so nothing is lost on failure. finishedAt
    // always moves, so a failing run doesn't retry on every Stop; the next debounce window retries.
    // A single --day run saw only that day's turns, so it leaves the offsets alone.
    if (ok && !opts.day) Object.assign(state.transcriptOffsets, ends);
    for (const id of Object.keys(state.transcriptOffsets)) if (!sessions.has(id) && !(id in ends)) delete state.transcriptOffsets[id];
    if (state.skipped) for (const d of Object.keys(state.skipped)) if (d < prevDay(today)) delete state.skipped[d];
    state.finishedAt = new Date().toISOString();
    saveState(scope.scope, state);
  }
  return results;
}

function parseArgs(argv: string[]) {
  const o: { scope?: string; cwd?: string; final: boolean; day?: string; dryRun: boolean; now?: Date } = { final: false, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--scope") o.scope = argv[++i];
    else if (a === "--cwd") o.cwd = argv[++i];
    else if (a === "--day") o.day = argv[++i];
    else if (a === "--now") o.now = new Date(argv[++i]);
    else if (a === "--final") o.final = true;
    else if (a === "--dry-run") o.dryRun = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  return o;
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const scopes = loadScopes();
  const scope = o.scope ? scopes.find((s) => s.scope === o.scope) : scopeForCwd(o.cwd ?? process.cwd(), scopes);
  if (!scope) { log(`no scope for ${o.scope ?? o.cwd ?? process.cwd()}`); process.exit(2); }

  // One writer per scope. Re-exec under flock(1): the lock is released by the kernel even on a crash.
  if (process.env.AUTO_JOURNAL_LOCKED !== "1" && !o.dryRun) {
    mkdirSync(dirname(lockPath(scope.scope)), { recursive: true });
    const r = spawnSync("flock", [...(o.final ? ["-w", "600"] : ["-n"]), "-E", "75", lockPath(scope.scope),
      process.execPath, ...process.argv.slice(1)], { stdio: "inherit", env: { ...process.env, AUTO_JOURNAL_LOCKED: "1" } });
    if (r.status === 75) log(`${scope.scope}: another run holds the lock; skipping`);
    process.exit(r.status === 75 ? 0 : (r.status ?? 1));
  }
  const results = await run(scope, { now: o.now, day: o.day, dryRun: o.dryRun });
  process.exit(results.some((r) => r.reason.startsWith("failed")) ? 1 : 0);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main().catch((e) => { log(String(e?.stack ?? e)); process.exit(1); });
