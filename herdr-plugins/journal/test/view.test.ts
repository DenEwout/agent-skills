process.env.TZ = "Europe/Brussels"; // the real fixture's activity log is in UTC, its note in local time
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { emptyNote, type Scope } from "../format.ts";
import { readActivity, recomputeTotal, unaccountedGaps } from "../model.ts";
import { ASCII, ICON_SETS, markerWidth, NERD, strWidth, UNICODE } from "../text.ts";
import {
  buildRows, gutterOf, handleKey, HELP, hints, initialState, inline, parseKeys, rangeSummary, relDay, render, scrollToSelection, selectable,
  type State, stripAnsi,
} from "../view.ts";

const scope: Scope = { scope: "acme", codeDirs: ["~/IdeaProjects/acme"], vault: "/v", journalDir: "Journal", title: "ACME" };
const A = "- [duration:: 1h30] [ticket:: BILLING-2881] — 09:00-10:30 migration bug fix and a regression test ^auto-a1b2c3";
const M = "- [duration:: 1h] [ticket:: BILLING-1] meeting";
const md = recomputeTotal(emptyNote(scope, "2026-12-20")
  .replace("## Notes\n", "## Notes\n\n- Decided to drop the cache ^auto-n0t3s1\n- My own note\n")
  .replace("## Time\n\n", `## Time\n\n${A}\n${M}\n\n`));
const todo = { day: "2026-12-19", text: "call Jan", auto: false, file: "/v/Journal/2026-12-19-daily.md", line: 3, raw: "- [ ] call Jan" };
const base = (p: Partial<State> = {}) => initialState({
  cwd: "/x", today: "2026-12-20", scope, md, gaps: [[48, 51]], todos: [todo], now: 0, ...p,
});

// the note the real journaler wrote in the end-to-end run, with its activity log
const FIX = join(import.meta.dirname, "fixtures", "real");
const realMd = readFileSync(join(FIX, "2026-12-20-daily.md"), "utf8");
const realGaps = unaccountedGaps(readActivity(join(FIX, "2026-12-20.jsonl")), realMd, "2026-12-20");
const realTodo = { day: "2026-12-20", text: "Ask [[Sam]] to requeue the failed nightly batches in prod (BILLING-2881)", auto: true, file: "/v/x.md", line: 16, raw: "" };
const real = (p: Partial<State> = {}) => base({ md: realMd, gaps: realGaps, todos: [realTodo], ...p });

const plain = (s: State, w = 42, h = 60) => render(s, w, h).lines.map((l) => stripAnsi(l).replace(/\u00a0/g, " ").trimEnd());
const keys = (s: State, data: string) => {
  const effects = [];
  for (const k of parseKeys(data)) { const r = handleKey(s, k); s = r.state; if (r.effect) effects.push(r.effect); }
  return { s, effects };
};
const selRow = (s: State) => buildRows(s).filter(selectable)[s.sel];
const select = (s: State, f: (r: ReturnType<typeof selRow>) => boolean) => {
  const i = buildRows(s).filter(selectable).findIndex(f);
  assert.ok(i >= 0);
  return { ...s, focus: "note" as const, sel: i };
};

test("frame fits every width from 34 to 60 and drops no words", () => {
  for (const s of [base({ focus: "note" }), real({ focus: "note" })])
    for (const w of [34, 36, 42, 60]) {
      const lines = plain(s, w, 80);
      for (const l of lines) assert.ok(strWidth(l) <= w, `${w}: ${l}`);
      const text = lines.join(" ").replace(/\s+/g, " ");
      for (const word of s.md === realMd ? ["validationQuery", "SQL_DS.xml", "Robin", "requeue", "GeoJSON"] : ["regression", "Decided", "call Jan"])
        assert.ok(text.includes(word), `${w}: missing ${word}`);
    }
});

test("one text column: every row's text starts at column 3, nested items two further", () => {
  for (const w of [36, 42, 60]) {
    const lines = plain(real(), w, 80).slice(4, -1).filter((l) => l.trim() && !l.startsWith("─"));
    for (const l of lines) {
      const lead = l.match(/^ (.) (\s*)/)!;
      assert.ok(lead, `${w}: ${l}`);
      assert.ok(lead[2].length % 2 === 0, `${w}: odd indent in ${JSON.stringify(l)}`);
    }
    const starts = (prefix: string) => plain(real(), w, 80).find((l) => l.includes(prefix))!.indexOf(prefix);
    assert.equal(starts("Standup"), 3);
    assert.equal(starts("30min"), 3);
    assert.equal(starts("Ask Sam"), 3);
    assert.equal(starts("19:15-19:45"), 3);
    assert.equal(starts("Fix: validationQuery"), 5);
  }
});

test("header: scope, date, today, total with split; two lines at most", () => {
  const l = plain(base());
  assert.equal(l[0], " ACME · Sun 20 Dec · today");
  assert.equal(l[1], " ◷ 2h30 · 1h ✓ · ~1h30 est.");
  assert.match(l[2], /^› note, todo or 2h ABC-1 review/);
  assert.equal(l[3][0], "─");
});

test("past day: one reverse-video line led by ◂, input goes to today", () => {
  const f = render(base({ day: "2026-12-19", md: undefined }), 42, 40);
  const l = f.lines.map((x) => stripAnsi(x).trimEnd());
  assert.equal(l[0], " ◂ ACME · Sat 19 Dec · yesterday");
  assert.match(f.lines[0], /^\x1b\[7m/);
  assert.equal(l[2], "› logs to today, not Sat 19 Dec");
  assert.ok(l.includes(" no note for Sat 19 Dec") || l.some((x) => x.includes("no note for Sat 19 Dec")));
  assert.equal(relDay("2026-12-15", "2026-12-20"), "5 days ago");
});

test("sections share one header pattern; the file's section names are used", () => {
  const l = plain(base());
  assert.ok(l.includes(" ▾ ✎ Notes  2"));
  assert.ok(l.includes(" ▾ ◷ Time  2h30 ~1h30  1 ░"));
  assert.ok(l.includes(" ▾ ☐ Open todos  1 · all days"));
});

test("time entries: line 1 duration, ticket, range; the description below at the text column", () => {
  const l = plain(base());
  const i = l.indexOf(" ~ 1h30    BILLING-2881  09:00-10:30");
  assert.ok(i > 0);
  assert.equal(l[i + 1], "   migration bug fix and a regression test");
  assert.ok(l.includes("   1h      BILLING-1"));
  assert.ok(l.includes(" ░ 12:00-13:00  1h unaccounted"));
});

test("many clock ranges: span and count on line 1, the full list only when selected", () => {
  assert.equal(rangeSummary(["18:00-18:30", "18:45-19:00", "19:45-20:15", "21:30-21:45"]), "18:00-21:45\u00a0·4");
  assert.equal(rangeSummary(["09:00-10:00"]), "09:00-10:00");
  const l = plain(real());
  const i = l.indexOf(" ~ 1h30    BILLING-2881  18:00-21:45 ·4");
  assert.ok(i > 0);
  assert.equal(l[i + 1], "   Fix stale SQL connections in DOCS");
  assert.ok(!l.some((x) => x.includes("18:45-19:00")));
  const sel = plain(select(real(), (r) => r.kind === "entry" && r.raw!.includes("6bp9ys")));
  const j = sel.indexOf("▌~ 1h30    BILLING-2881  18:00-21:45 ·4");
  assert.ok(j > 0, sel.join("\n"));
  assert.equal(sel[j + 1], "▌  18:00-18:30, 18:45-19:00, 19:45-20:15,");
  assert.equal(sel[j + 2], "▌  21:30-21:45");
  assert.equal(sel[j + 3], "▌  Fix stale SQL connections in DOCS");
});

test("markdown is rendered: links, code, nested bullets, checkboxes", () => {
  assert.deepEqual(inline("see [[Sam]] and [[Page|the alias]] in `SQL_DS.xml` ^auto-abc123"), {
    text: "see Sam and the alias in SQL_DS.xml", spans: [[4, 7, "link"], [12, 21, "link"]],
  });
  const l = plain(real());
  assert.ok(l.includes(" • Standup: Robin is out tomorrow"));
  assert.ok(l.includes("   • Fix: validationQuery in SQL_DS.xml to"));
  assert.ok(l.some((x) => x.startsWith(" ☐ Ask Sam to requeue")));
  assert.ok(!l.some((x) => /\[\[|`|- \[ \]|^ - /.test(x)));
  const raw = render(real(), 42, 60).lines.find((x) => stripAnsi(x).includes("Standup"))!;
  assert.match(raw, /\x1b\[4;36mRobin/);
});

test("done tasks: ☑, dim, completion date like the todo dates, no ✅ noise", () => {
  const withDone = realMd.replace("## Time", "- [x] Send the report ✅ 2026-12-19\n\n## Time");
  const s = real({ md: withDone });
  const l = plain(s);
  assert.ok(l.includes(" ☑ Send the report  19 Dec"));
  const raw = render(s, 42, 60).lines.find((x) => stripAnsi(x).includes("Send the report"))!;
  assert.match(raw, /\x1b\[2m☑/);
  const r = keys(select(s, (x) => x.kind === "task" && !!x.done), "\r");
  assert.deepEqual(r.effects, []);
  assert.equal(r.s.message?.text, "already done");
});

test("a task in Notes checks off like one in Open todos", () => {
  const s = select(real(), (r) => r.kind === "task" && r.section === "Notes");
  const line = realMd.split("\n").findIndex((x) => x.includes("Ask [[Sam]]"));
  assert.deepEqual(keys(s, "\r").effects, [{ type: "check", task: { line, raw: realMd.split("\n")[line] } }]);
  assert.equal(hints(s, selRow(s)).split("  ")[0], "enter done");
  const t = select(real(), (r) => r.kind === "todo");
  assert.equal(hints(t, selRow(t)).split("  ")[0], "enter done");
});

test("estimated rows are dim, mine are not; one selection style for every row type", () => {
  const raw = render(base(), 42, 40).lines;
  assert.match(raw.find((x) => stripAnsi(x).includes("BILLING-2881"))!, /\x1b\[2m1h30/);
  assert.doesNotMatch(raw.find((x) => stripAnsi(x).includes("My own note"))!, /\x1b\[2mMy/);
  assert.ok(!raw.some((x) => x.includes("^auto")));
  for (const kind of ["section", "note", "task", "entry", "gap", "todo"]) {
    const lines = render(select(real(), (r) => r.kind === kind), 42, 60).lines.filter((l) => l.startsWith("\x1b[36m▌"));
    assert.ok(lines.length >= 1, kind);
    for (const l of lines) assert.match(l, /\x1b\[[0-9;]*7m/, kind);
  }
});

test("cyan only for the selection bar, links and the prompt", () => {
  const all = render(select(real(), (r) => r.kind === "gap"), 42, 60).lines.join("\n");
  const uses = [...all.matchAll(/\x1b\[([0-9;]*36[0-9;]*)m(.)/g)].map((m) => m[2]);
  for (const c of uses) assert.ok(["▌", "›", "R", "S"].includes(c), `cyan on ${c}`);
});

test("footer: herdr key names, one order, main action first, ? keys last", () => {
  assert.equal(hints(base({ canBack: true })), "enter send  tab list  esc back  ctrl+c close");
  // outside the herdr TUI nothing can take focus back, so esc is not offered
  assert.equal(hints(base()), "enter send  tab list  ctrl+c close");
  const est = select(base(), (r) => r.kind === "entry" && !!r.estimated);
  assert.equal(hints(est, selRow(est)), "enter confirm  +/- 15m  C all  space fold  [ ] day  tab input  ? keys");
  const gap = select(base(), (r) => r.kind === "gap");
  assert.equal(hints(gap, selRow(gap)), "enter fill  C all  space fold  [ ] day  tab input  ? keys");
  const t = select(base({ day: "2026-12-19" }), (r) => r.kind === "todo");
  assert.equal(hints(t, selRow(t)), "enter done  space fold  [ ] day  t today  tab input  ? keys");
  assert.equal(plain(est, 34).at(-1)!.trim(), "enter confirm  +/- 15m  ? keys");
  for (const h of [hints(base()), hints(est, selRow(est))]) assert.doesNotMatch(h, /[⏎⇥␣↑^]/);
});

test("enter without a main action says why", () => {
  const r = keys(select(real(), (x) => x.kind === "note"), "\r");
  assert.deepEqual(r.effects, []);
  assert.match(plain(r.s).at(-1)!, /notes have no action here/);
  assert.equal(keys(select(base(), (x) => x.kind === "entry" && !x.estimated), "\r").s.message?.text, "already confirmed");
});

test("wording: lowercase, no trailing period", () => {
  const states = [
    base({ md: undefined, gaps: [] }), base({ hasActivity: false, gaps: [] }), base({ todos: [] }),
    base({ scope: undefined, scopesError: "no scopes configured: create ~/.config/auto-journal/scopes.json" }),
    base({ scope: undefined, md: undefined, scopes: [scope] }),
  ];
  const texts = states.flatMap((s) => buildRows(s).filter((r) => r.kind === "info").map((r) => r.parts[0].text));
  assert.ok(texts.includes("nothing logged yet today, type above to start"));
  assert.ok(texts.some((t) => t.startsWith("no activity log for today yet")));
  assert.ok(texts.includes("no open todos"));
  for (const t of texts) { assert.doesNotMatch(t, /\.$/, t); assert.match(t, /^[a-z]/, t); }
  for (const [k, d] of HELP) { assert.doesNotMatch(d, /\.$/); assert.doesNotMatch(k, /[⏎⇥␣↑]/); }
  assert.deepEqual(keys(base({ scope: undefined, md: undefined, scopes: [scope] }), "1").effects, [{ type: "pickScope", index: 0 }]);
});

test("pending and failed runs show under the input, wrapped", () => {
  const l = plain(base({ now: 10_000, runs: [
    { id: "1", text: "2h review", started: 4_000, status: "pending" },
    { id: "2", text: "oops", started: 0, status: "failed", detail: "claude not found on PATH (set AUTO_JOURNAL_CLAUDE)" },
  ] }));
  assert.equal(l[3], " ⟳ 2h review · 6s");
  assert.equal(l[4], " ✗ oops");
  assert.match(l[5], /^ {3}claude not found on PATH/);
  assert.equal(hints(base({ canBack: true, runs: [{ id: "2", text: "oops", started: 0, status: "failed" }] })), "enter send  up retry  tab list  esc back  ctrl+c close");
});

test("input wraps and the cursor follows", () => {
  const f = render(base({ input: "x".repeat(50), cursor: 50 }), 42, 40);
  const l = f.lines.map(stripAnsi);
  assert.equal(l[2], "› " + "x".repeat(39));
  assert.equal(l[3].trimEnd(), "  " + "x".repeat(11));
  assert.deepEqual(f.cursor, [4, 14]);
});

test("parseKeys: escape alone, arrows, paste and focus markers, unicode", () => {
  assert.deepEqual(parseKeys("\x1b"), [{ name: "escape" }]);
  assert.deepEqual(parseKeys("\x1b[A\x1b[B\t\x1b[Z\r"), [{ name: "up" }, { name: "down" }, { name: "tab" }, { name: "backtab" }, { name: "enter" }]);
  assert.deepEqual(parseKeys("\x1b[200~hé\x1b[201~\x1b[I"), [{ name: "char", ch: "h" }, { name: "char", ch: "é" }]);
});

test("typing never triggers actions", () => {
  const { s, effects } = keys(base(), "c+-Cjkqr[]t?o g");
  assert.equal(s.input, "c+-Cjkqr[]t?o g");
  assert.deepEqual(effects, []);
  assert.deepEqual(keys(s, "\r").effects, [{ type: "submit", text: "c+-Cjkqr[]t?o g" }]);
});

test("esc goes back and keeps the panel and the text; q and ctrl+c close; r refreshes", () => {
  const r = keys(base({ input: "half", cursor: 4, canBack: true }), "\x1b");
  assert.deepEqual(r.effects, [{ type: "back" }]);
  assert.equal(r.s.input, "half");
  assert.deepEqual(keys(base(), "\x03").effects, [{ type: "close" }]);
  assert.deepEqual(keys(base({ focus: "note" }), "q").effects, [{ type: "close" }]);
  assert.deepEqual(keys(base({ focus: "note" }), "r").effects, [{ type: "refresh" }]);
  assert.deepEqual(keys(base({ focus: "note" }), "o").effects, []);
});

test("tab and down go from the input to the list; tab and i come back", () => {
  assert.equal(keys(base(), "\t").s.focus, "note");
  assert.equal(keys(base(), "\x1b[B").s.focus, "note");
  assert.equal(keys(base({ focus: "note" }), "\t").s.focus, "input");
  assert.equal(keys(base({ focus: "note" }), "i").s.focus, "input");
});

test("enter is the main action on every row type", () => {
  const sec = keys(select(base(), (r) => r.kind === "section" && r.section === "Notes"), "\r");
  assert.ok(sec.s.collapsed.has("Notes"));
  assert.deepEqual(sec.effects, [{ type: "collapsed" }]);
  const line = md.split("\n").indexOf(A);
  assert.deepEqual(keys(select(base(), (r) => r.kind === "entry" && !!r.estimated), "\r").effects, [{ type: "confirm", line, raw: A }]);
  const gap = keys(select(base(), (r) => r.kind === "gap"), "\r");
  assert.equal(gap.s.focus, "input");
  assert.equal(gap.s.input, "12:00-13:00 ");
  assert.deepEqual(keys(select(base(), (r) => r.kind === "todo"), "\r").effects, [{ type: "check", task: { file: todo.file, line: todo.line, raw: todo.raw } }]);
});

test("space folds the section of the selected row and keeps the selection on its header", () => {
  const r = keys(select(base(), (r) => r.kind === "entry"), " ");
  assert.ok(r.s.collapsed.has("Time"));
  assert.equal(selRow(r.s).section, "Time");
  assert.ok(plain(r.s).includes("▌▸ ◷ Time  2h30 ~1h30  1 ░"));
});

test("c, +, -, C on entries", () => {
  const s = select(base(), (r) => r.kind === "entry" && !!r.estimated);
  const line = md.split("\n").indexOf(A);
  assert.deepEqual(keys(s, "c").effects, [{ type: "confirm", line, raw: A }]);
  assert.deepEqual(keys(s, "+").effects, [{ type: "adjust", line, raw: A, slots: 1 }]);
  assert.deepEqual(keys(s, "-").effects, [{ type: "adjust", line, raw: A, slots: -1 }]);
  assert.deepEqual(keys(s, "C").effects, [{ type: "confirmDay" }]);
});

test("[ ] t move between days; gaps can't be filled on a past day", () => {
  let { s, effects } = keys(base({ focus: "note" }), "[");
  assert.equal(s.day, "2026-12-19");
  assert.deepEqual(effects, [{ type: "day" }]);
  ({ s } = keys(s, "["));
  assert.equal(s.day, "2026-12-18");
  ({ s } = keys(s, "t"));
  assert.equal(s.day, "2026-12-20");
  assert.equal(keys(s, "]").s.day, "2026-12-21");
  const r = keys(select(base({ day: "2026-12-19" }), (x) => x.kind === "gap"), "\r");
  assert.equal(r.s.input, "");
  assert.equal(r.s.message?.error, true);
});

test("? shows all keys; any key closes it", () => {
  let { s } = keys(base({ focus: "note" }), "?");
  assert.ok(plain(s).some((l) => l.includes("esc") && l.includes("back to the pane")));
  ({ s } = keys(s, "x"));
  assert.equal(s.help, false);
});

test("scrollToSelection keeps the selected row, expanded detail included, on screen", () => {
  const long = recomputeTotal(emptyNote(scope, "2026-12-20").replace("## Time\n\n",
    `## Time\n\n${Array.from({ length: 40 }, (_, i) => `- [duration:: 15min] — entry ${i} ^auto-aaaa${String(i).padStart(2, "0")}`).join("\n")}\n\n`));
  let s = base({ md: long, focus: "note", gaps: [] });
  ({ s } = keys(s, "G"));
  s = scrollToSelection(s, 42, 20);
  assert.ok(plain(s, 42, 20).some((l) => l.startsWith("▌☐ call Jan")));
  const r = scrollToSelection(select(real(), (x) => x.kind === "entry" && x.raw!.includes("6bp9ys")), 42, 16);
  const shown = plain(r, 42, 16);
  assert.ok(shown.some((l) => l.includes("21:30-21:45") && l.startsWith("▌")), shown.join("\n"));
});

test("nerd icons are used when configured", async () => {
  const { NERD } = await import("../text.ts");
  assert.ok(plain(base({ icons: NERD })).some((l) => l.includes(`${NERD.time} Time`)));
});

test("format.ts is byte-identical to the journaler's copy", (t) => {
  const other = join(import.meta.dirname, "..", "..", "..", "plugins", "beta", "journaler", "format.ts");
  if (!existsSync(other)) return t.skip("journaler copy not in this checkout");
  assert.equal(readFileSync(join(import.meta.dirname, "..", "format.ts"), "utf8"), readFileSync(other, "utf8"));
});

// ── hosts: any icon set, any size ──────────────────────────────────────────────────────────────────
test("every icon set: text starts in one column, markers padded to the widest", () => {
  assert.equal(gutterOf(UNICODE), 3);
  assert.equal(gutterOf(NERD), 3);
  assert.equal(gutterOf(ASCII), 5); // "[ ]" is three wide
  for (const [name, ic] of Object.entries(ICON_SETS)) {
    const g = gutterOf(ic);
    for (const w of [34, 42, 80]) {
      const l = plain(real({ icons: ic }), w, 80);
      const starts = (prefix: string) => l.find((x) => x.includes(prefix))!.indexOf(prefix);
      for (const p of ["Standup", "30min", "Ask Sam", "19:15-19:45", "Notes"])
        assert.equal(starts(p) - (p === "Notes" ? strWidth(ic.notes) + 1 : 0), g, `${name} ${w}: ${p}`);
      assert.equal(starts("Fix: validationQuery"), g + 2, `${name} ${w}`);
      for (const x of l) assert.ok(strWidth(x) <= w, `${name} ${w}: ${x}`);
    }
  }
});

test("ascii set: only printable ascii on screen", () => {
  const ascii = (s: State) => render({ ...s, icons: ASCII }, 42, 80).lines.map(stripAnsi).join("\n");
  for (const s of [real({ focus: "note" }), real({ day: "2026-12-19", md: undefined }),
    real({ runs: [{ id: "1", text: "2h X", started: 0, status: "pending" }, { id: "2", text: "y", started: 0, status: "failed", detail: "boom" }] })]) {
    const text = ascii(s).replace(/\[\[|\]\]/g, "");
    // note content itself may carry non-ascii (names, the vault's own text); the chrome must not
    const chrome = text.split("\n").map((l) => l.slice(0, gutterOf(ASCII)) ).join("");
    assert.match(chrome, /^[\x20-\x7e]*$/, chrome);
  }
  const l = plain(real({ icons: ASCII }));
  assert.equal(l[0], " ACME - Sun 20 Dec - today");
  assert.ok(l.some((x) => x.startsWith(" v   = Notes")), l.join("\n"));
  assert.ok(l.some((x) => /^ \[ \] Ask Sam/.test(x)));
  assert.ok(l.some((x) => /^ ~   30min/.test(x)));
  assert.ok(l.some((x) => /^ #   \d\d:\d\d-/.test(x)));
  assert.match(l[3], /^-+$/);
  assert.ok(markerWidth(ASCII) === 3);
});

test("beyond 80 columns the content uses the full width of the pane", () => {
  for (const w of [81, 120, 160, 200]) for (const s of [real({ focus: "note" }), real({ input: "x ".repeat(200), cursor: 400 })]) {
    const l = render(s, w, 40).lines.map((x) => stripAnsi(x).replace(/\u00a0/g, " "));
    for (const x of l) assert.ok(strWidth(x) <= w, `${w}: ${x}`);
    assert.ok(l.includes("─".repeat(w)), `${w}: the rule spans the pane`);
    if (s.focus === "note") assert.equal(strWidth(l.find((x) => x.startsWith("▌"))!), w, `${w}: the selection block reaches the edge`);
    else assert.ok(l.some((x) => strWidth(x.trimEnd()) > 80), `${w}: the input wraps at the pane width`);
  }
});

test("short heights: one header line and no rule up to 12 rows, no footer up to 6, the full frame from 13", () => {
  const runs = [1, 2, 3].map((i) => ({ id: `${i}`, text: `line ${i}`, started: 0, status: "pending" as const }));
  for (const h of [4, 6, 7, 8, 10, 12, 13, 20]) for (const s of [real(), real({ focus: "note" }), real({ runs }), real({ input: "x ".repeat(200), cursor: 400 })]) {
    const f = render(s, 34, h);
    assert.equal(f.lines.length, h);
    const l = f.lines.map(stripAnsi);
    assert.match(l[0], /ACME/, `${h}`);
    assert.equal(l.some((x) => /^─+$/.test(x)), h > 12, `${h}: rule\n${l.join("\n")}`);
    assert.equal(/◷/.test(l[1]), h > 12, `${h}: second header line`);
    assert.match(l[0], h > 12 ? /today/ : /3h15/, `${h}: header`);
    const footer = /enter |tab |\? keys/.test(l[h - 1]);
    assert.equal(footer, h > 6, `${h}: footer\n${l.join("\n")}`);
    if (f.cursor) assert.ok(f.cursor[0] >= 1 && f.cursor[0] <= h, `${h}: cursor ${f.cursor}`);
  }
  // three runs on 5 rows collapse into one count line
  assert.ok(render(real({ runs }), 34, 5).lines.map(stripAnsi).some((x) => x.includes("3 running")));
});

test("keys: both CSI and SS3 arrows, home and end; 0x7f and 0x08 are backspace; paste markers dropped", () => {
  const n = (d: string) => parseKeys(d).map((k) => (k.name === "char" ? k.ch : k.name));
  assert.deepEqual(n("\x1b[A\x1bOA\x1b[B\x1bOB\x1b[H\x1bOH\x1b[1~\x1b[F\x1bOF\x1b[4~"), ["up", "up", "down", "down", "home", "home", "home", "end", "end", "end"]);
  assert.deepEqual(n("\x7f\x08"), ["backspace", "backspace"]);
  assert.deepEqual(n("\x1b[200~ab\x1b[201~"), ["a", "b"]);
  assert.deepEqual(n("\x1b"), ["escape"]);
});

test("esc does nothing where the host can't move focus; q and ctrl+c always close", () => {
  for (const focus of ["input", "note"] as const) {
    assert.equal(handleKey(base({ focus }), { name: "escape" }).effect, undefined);
    assert.deepEqual(handleKey(base({ focus, canBack: true }), { name: "escape" }).effect, { type: "back" });
    assert.deepEqual(handleKey(base({ focus }), { name: "ctrl-c" }).effect, { type: "close" });
  }
  assert.deepEqual(handleKey(base({ focus: "note" }), { name: "char", ch: "q" }).effect, { type: "close" });
  assert.deepEqual(handleKey(base({ scope: undefined }), { name: "char", ch: "q" }).effect, { type: "close" });
  assert.equal(hints(base({ scope: undefined })), "1-9 pick  q close");
});

test("narrow widths: nothing wraps in the header, no line is wider than the screen, down to 16 columns", () => {
  for (const w of [16, 20, 24, 28, 33, 34, 42]) for (const h of [6, 10, 20]) for (const s of [real(), real({ focus: "note" }), real({ help: true }), real({ day: "2026-12-18" })]) {
    const f = render(s, w, h);
    assert.equal(f.lines.length, h);
    for (const x of f.lines.map(stripAnsi)) assert.ok(strWidth(x) <= w, `${w}x${h}: "${x}"`);
    assert.match(stripAnsi(f.lines[0]), /ACME/);
  }
});

test("help scrolls with j k and the arrows on a short screen; any other key closes it", () => {
  let s = real({ help: true, focus: "note" });
  const first = stripAnsi(render(s, 30, 8).lines[2]);
  s = handleKey(s, { name: "char", ch: "j" }, 30, 8).state;
  s = handleKey(s, { name: "down" }, 30, 8).state;
  assert.equal(s.help, true);
  assert.equal(s.helpScroll, 2);
  assert.notEqual(stripAnsi(render(s, 30, 8).lines[2]), first);
  s = handleKey(s, { name: "char", ch: "x" }, 30, 8).state;
  assert.equal(s.help, false);
});
