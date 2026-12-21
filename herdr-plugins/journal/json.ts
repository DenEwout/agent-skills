// Machine-readable journal for programs that call it without a terminal. Same envelope and naming as the other
// plugins' CLIs (bkt-pr-reviews cli.ts), so callers can share code:
//   journal.ts state [--json]              { v, ...header, sections[{ id, title, count, items[{ id, status, actions }] }] }
//   journal.ts confirm <id> --json         c: confirm the estimate                         } each returns
//   journal.ts adjust <id> +1|-1 --json    + -: one 15min slot more or less (confirms too) } { v, ok, message,
//   journal.ts confirm-day --json          C: confirm all estimates of the day             }   [run], state }
//   journal.ts check <id> --json           enter on a task or todo: check it off           }
//   journal.ts add "<text>" --json         the input box: starts the detached /journal run, returns its run id
// Options: --cwd DIR (picks the scope like a workspace folder) or --scope ID, and --day YYYY-MM-DD.
// "fill" on a gap is front-end only: put the item's `fill` text in the input box.
// Exit code 0 when ok, 1 when not, 2 on usage errors. Without --json, actions print their message and state
// prints indented JSON. `journal.ts --json state` (flag first) works too.
// Items come from view.ts buildRows, the rows the terminal view draws, and actions from app.ts, so the
// terminal view and this CLI share one implementation.
import { createHash } from "node:crypto";
import { formatDuration, parseTimeEntry, rangeLabel } from "./format.ts";
import { actions, canCheck, canConfirm, openState, type Paths, takeDone } from "./app.ts";
import { type Run } from "./model.ts";
import { UNICODE } from "./text.ts";
import { buildRows, dayName, inline, rangeSummary, type Row, relDay, type State, totalSummary } from "./view.ts";

export const JSON_VERSION = 1;

export const COMMANDS = ["state", "confirm", "adjust", "confirm-day", "check", "add"];
export type Action = "confirm" | "adjust" | "check" | "fill";
export interface JRow {
  id: string;
  section: string; // the section id
  kind: "note" | "task" | "entry" | "gap" | "todo" | "info";
  // entry: estimated | confirmed; task, todo: open | done; gap: unaccounted; note: auto | mine; info: info
  status: "estimated" | "confirmed" | "open" | "done" | "unaccounted" | "auto" | "mine" | "info";
  detail?: string; // the secondary line as the terminal view shows it: "1h30  BILLING-2881  18:00-21:45 ·4", "20 Dec"
  text: string; // as shown: links resolved to their names, no backticks, no ^auto marker, no Dataview syntax
  links?: [number, number][]; // [start, end) code-unit ranges of text that were wiki links
  auto: boolean; // written by the journaler (an estimate, for entries)
  level?: number; // list nesting
  bullet?: boolean; // a "-" list item (not a task)
  done?: boolean; doneDay?: string; // tasks
  minutes?: number; ticket?: string; ranges?: string[]; duration?: string; // entries
  day?: string; // todos: the day the todo comes from
  from?: string; to?: string; fill?: string; // gaps: clock times (to exclusive) and the text "fill" puts in the input
  actions: Action[]; // what this item accepts: confirm, adjust, check (commands), fill (front end only)
}
/** id: notes, time, todos (stable), head for lines above the first section, else the title as a slug. */
export interface JSection { id: string; title: string; count: number; summary: string; empty?: string; items: JRow[] }
export interface JState {
  v: number;
  cwd: string;
  scope: { id: string; title: string } | null;
  scopes: { id: string; title: string }[];
  today: string;
  day: string; dayName: string; relative: string; isToday: boolean;
  total: { minutes: number; confirmed: number; estimated: number; text: string };
  hasNote: boolean; hasActivity: boolean;
  sections: JSection[];
  runs: { id: string; text: string; status: Run["status"]; started: string; detail?: string }[];
  logged: string[]; // input runs that finished since the last call; reported once
  errors: string[];
}

const hash = (s: string) => createHash("sha1").update(s).digest("hex").slice(0, 10);
const plain = (s: string) => s.replace(/\u00a0/g, " ");
const DONE_RE = /\s*✅\s*(\d{4}-\d{2}-\d{2})\s*$/;

/**
 * Stable row ids: the kind plus a hash of the source line (and its file for todos), so an id survives other
 * lines being added or removed. A repeated identical line gets "-2", "-3".
 */
function idOf(r: Row, s: State, seen: Map<string, number>): string {
  let base: string;
  if (r.kind === "gap") base = `gap-${rangeLabel(r.gap![0], r.gap![1]).replace(/[^0-9]/g, "")}`;
  else if (r.kind === "entry") base = `entry-${hash(r.raw!)}`;
  else if (r.task) base = `${r.kind}-${hash(`${r.task.file ?? s.day}\n${r.task.raw}`)}`;
  else base = `${r.kind}-${hash(`${r.section ?? ""}\n${r.parts.map((p) => p.text).join("\n")}`)}`;
  const n = (seen.get(base) ?? 0) + 1;
  seen.set(base, n);
  return n === 1 ? base : `${base}-${n}`;
}

/** Rows of the view for the JSON document and for id lookup: no folds, unicode icons (markers aren't sent). */
function rowsOf(s: State) {
  const all = buildRows({ ...s, collapsed: new Set(), icons: UNICODE });
  const seen = new Map<string, number>();
  return all.map((r) => ({ row: r, id: r.kind === "section" || r.kind === "blank" || r.kind === "scope" ? "" : idOf(r, s, seen) }));
}

function jrow(r: Row, id: string, s: State): JRow {
  const base = { id, section: "", auto: false, actions: [] as Action[], status: "info" as JRow["status"] };
  const shown = (src: string) => { const x = inline(src); return { text: plain(x.text), links: x.spans.map(([a, b]) => [a, b] as [number, number]) }; };
  switch (r.kind) {
    case "entry": {
      const e = parseTimeEntry(r.raw!)!;
      return {
        ...base, kind: "entry", auto: e.auto, status: e.auto ? "estimated" : "confirmed", ...shown(e.text),
        detail: [formatDuration(e.minutes), e.ticket, plain(rangeSummary(e.ranges))].filter(Boolean).join("  "),
        minutes: e.minutes, duration: formatDuration(e.minutes),
        ticket: e.ticket || undefined, ranges: e.ranges, actions: e.auto ? ["confirm", "adjust"] : ["adjust"],
      };
    }
    case "gap": {
      const [a, b] = rangeLabel(r.gap![0], r.gap![1]).split("-");
      // fill is done by the front end: put "from-to " in the input box (only today, as the input logs to today)
      return {
        ...base, kind: "gap", status: "unaccounted", text: plain(r.parts[0].text), from: a, to: b,
        detail: `${formatDuration((r.gap![1] - r.gap![0] + 1) * 15)} unaccounted`, minutes: (r.gap![1] - r.gap![0] + 1) * 15,
        fill: `${a}-${b} `, actions: s.day === s.today ? ["fill"] : [],
      };
    }
    case "todo": {
      const t = s.todos.find((x) => x.file === r.task!.file && x.line === r.task!.line)!;
      return { ...base, kind: "todo", status: "open", auto: t.auto, ...shown(t.text), detail: dayName(t.day).slice(4), day: t.day, done: false, actions: ["check"] };
    }
    case "task": {
      const body = r.task!.raw.replace(/^\s*([-*+]|\d+[.)])\s+\[[ xX]\]\s+/, "");
      const doneDay = body.match(DONE_RE)?.[1];
      return {
        ...base, kind: "task", status: r.done ? "done" : "open", auto: /\^auto-/.test(r.task!.raw), ...shown(body.replace(DONE_RE, "")),
        detail: doneDay ? dayName(doneDay).slice(4) : undefined, level: r.level || undefined,
        done: !!r.done, doneDay, actions: canCheck(r) ? [] : ["check"],
      };
    }
    case "note": {
      const p = r.parts[0];
      return {
        ...base, kind: "note", auto: p.style === "dim", status: p.style === "dim" ? "auto" : "mine", text: plain(p.text),
        links: (p.spans ?? []).filter(([, , st]) => st === "link").map(([a, b]) => [a, b] as [number, number]),
        level: r.level || undefined, bullet: !!r.marker || undefined,
      };
    }
    default:
      return { ...base, kind: "info", text: plain(r.parts.map((p) => p.text).join(" ")) };
  }
}

/** Stable section ids: the three the journal knows, else a slug of the title (first free-form one: notes). */
function sectionId(title: string, before: JSection[]): string {
  if (title === "Time") return "time";
  if (title === "Open todos") return "todos";
  if (title === "Notes" || !before.some((x) => x.id === "notes")) return "notes";
  return title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || `section-${before.length}`;
}

/** Section summaries as words, without icons: "3h15 ~2h · 2 gaps", "1 open · all days", "6 lines". */
function summaryOf(s: State, title: string): string {
  if (title === "Time") {
    const t = totalSummary(s.md);
    const parts = [t.total ? `${formatDuration(t.total)}${t.estimated ? ` ~${formatDuration(t.estimated)}` : ""}` : ""];
    if (s.gaps.length) parts.push(`${s.gaps.length} ${s.gaps.length === 1 ? "gap" : "gaps"}`);
    return parts.filter(Boolean).join(" · ");
  }
  if (title === "Open todos") return `${s.todos.length} open · all days`;
  const rows = rowsOf({ ...s }).filter((x) => x.row.section === title && x.row.kind !== "section" && x.row.kind !== "blank" && x.row.kind !== "info");
  return `${rows.length}`;
}

export function toJson(s: State, logged: Run[] = [], errors: string[] = []): JState {
  const t = totalSummary(s.md);
  const sections: JSection[] = [];
  let cur: JSection | undefined;
  for (const { row, id } of rowsOf(s)) {
    if (row.kind === "section") {
      sections.push(cur = { id: sectionId(row.section!, sections), title: row.section!, count: 0, summary: summaryOf(s, row.section!), items: [] });
      continue;
    }
    if (row.kind === "blank" || row.kind === "scope") continue;
    if (!cur) sections.push(cur = { id: "head", title: "", count: 0, summary: "", items: [] }); // lines above the first section
    const { kind, text, status, section: _s, ...rest } = jrow(row, id, s);
    if (kind === "info") { cur.empty = text; continue; } // "no open todos", "no time logged": the section's empty text
    const j = { id, section: cur.id, kind, status, text, ...rest } as JRow; // the telling fields first, for people reading it
    for (const k of Object.keys(j) as (keyof JRow)[]) if (j[k] === undefined || (k === "links" && !(j.links ?? []).length)) delete j[k];
    cur.items.push(j);
    cur.count = cur.items.length;
  }
  return {
    v: JSON_VERSION,
    cwd: s.cwd,
    scope: s.scope ? { id: s.scope.scope, title: s.scope.title } : null,
    scopes: s.scopes.map((x) => ({ id: x.scope, title: x.title })),
    today: s.today, day: s.day, dayName: dayName(s.day), relative: relDay(s.day, s.today), isToday: s.day === s.today,
    total: {
      minutes: t.total, confirmed: t.total - t.estimated, estimated: t.estimated,
      text: t.total === 0 ? "nothing logged" : t.estimated
        ? `${formatDuration(t.total)} · ${formatDuration(t.total - t.estimated)} confirmed · ~${formatDuration(t.estimated)} est.`
        : `${formatDuration(t.total)} confirmed`,
    },
    hasNote: s.md !== undefined, hasActivity: s.hasActivity,
    sections: s.scope ? sections : [],
    runs: s.runs.map((r) => ({ id: r.id, text: r.text, status: r.status, started: new Date(r.started).toISOString(), ...(r.detail ? { detail: r.detail } : {}) })),
    logged: logged.map((r) => r.text),
    errors: [...(s.scopesError ? [s.scopesError] : []), ...(!s.scope && !s.scopesError ? [`no journal scope for ${s.cwd}`] : []), ...errors],
  };
}

/** Finds a row by its JSON id in the state as it is now. */
export function findRow(s: State, id: string): Row | undefined {
  return rowsOf(s).find((x) => x.id === id)?.row;
}

/** Runs one --json command. Returns the document to print and the exit code. */
export function runJson(argv: string[], paths: Paths): { out: object; code: number } {
  const flag = (n: string) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  const pos = argv.filter((a, i) => !a.startsWith("--") && !(i > 0 && ["--cwd", "--scope", "--day"].includes(argv[i - 1])));
  const [cmd = "state", ...rest] = pos;
  const day = flag("--day");
  if (day !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(day)) return { out: { v: JSON_VERSION, ok: false, message: `bad --day: ${day}` }, code: 2 };
  const opened = openState({ cwd: flag("--cwd"), scope: flag("--scope"), day, paths });
  const done = takeDone(opened.state, paths);
  const s = done.state;
  const doc = (st: State) => toJson(st, done.logged, opened.warnings);
  const reply = (ok: boolean, message: string, st: State, extra: object = {}) =>
    ({ out: { v: JSON_VERSION, ok, message, ...extra, state: doc(st) }, code: ok ? 0 : 1 });
  const usage = (m: string) => ({ out: { v: JSON_VERSION, ok: false, message: `usage: journal ${m}` }, code: 2 });

  if (cmd === "state") return { out: doc(s), code: 0 };
  if (!s.scope) return reply(false, s.scopesError ?? `no journal scope for ${s.cwd}`, s);
  switch (cmd) {
    case "confirm": case "adjust": case "check": {
      if (!rest[0]) return usage(`${cmd}: needs a row id`);
      const row = findRow(s, rest[0]);
      if (!row) return reply(false, "that row is gone: reloaded", s);
      if (cmd === "check") {
        const why = canCheck(row);
        return why ? reply(false, why, s) : wrap(actions.check(s, paths, row.task!));
      }
      if (row.kind !== "entry") return reply(false, "not a time entry", s);
      if (cmd === "confirm") {
        const why = canConfirm(row);
        return why ? reply(false, why, s) : wrap(actions.confirm(s, paths, { line: row.line!, raw: row.raw! }));
      }
      const by = rest[1];
      if (by !== "+1" && by !== "-1" && by !== "1") return usage("adjust: needs +1 or -1");
      return wrap(actions.adjust(s, paths, { line: row.line!, raw: row.raw! }, by === "-1" ? -1 : 1));
    }
    case "confirm-day":
      if (totalSummary(s.md).estimated === 0) return reply(false, "nothing to confirm", s);
      return wrap(actions.confirmDay(s, paths));
    case "add": {
      // add always logs to today; the state returned stays on the day asked for
      const text = rest.join(" ");
      const r = actions.add(s, paths, text);
      return reply(r.ok, r.message, r.state, r.run ? { run: r.run.id } : {});
    }
    default:
      return usage(`unknown command: ${cmd} (state, confirm, adjust, confirm-day, check, add)`);
  }
  function wrap(r: { ok: boolean; message: string; state: State }) { return reply(r.ok, r.message, r.state); }
}
