import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  adjustEntry, confirmDay, confirmEntry, coveredSlots, layoutOf, loadCollapsed, loadRuns, recomputeTotal, saveCollapsed,
  scanTodos, startRun, unaccountedGaps, writeIfUnchanged,
} from "../model.ts";
import { emptyNote, type Scope } from "../format.ts";

const scope: Scope = { scope: "acme", codeDirs: ["~/IdeaProjects/acme"], vault: "/v", journalDir: "Journal", title: "ACME" };
const note = (time: string[]) =>
  emptyNote(scope, "2026-12-20").replace("## Time\n\n**Total: 0min**\n", `## Time\n\n${time.join("\n")}\n\n**Total: 0min**\n`);
const A = "- [duration:: 1h30] [ticket:: BILLING-2881] — 09:00-10:30 migration bug fix ^auto-a1b2c3";
const B = "- [duration:: 45min] — 10:30-11:15 review ^auto-x9y8z7";
const M = "- [duration:: 1h] [ticket:: BILLING-1] meeting";
const lineOf = (md: string, l: string) => md.split("\n").indexOf(l);
const timeBody = (md: string) => md.split("## Time")[1].split("## Open todos")[0];

test("layoutOf finds sections and ignores headings in code fences", () => {
  const l = layoutOf("# t\n## A\nx\n```\n## not\n```\n## B\ny");
  assert.deepEqual(l.sections.map((s) => [s.title, s.heading, s.end]), [["A", 1, 6], ["B", 6, 8]]);
});

test("recomputeTotal rewrites Total with the confirmed/estimated split", () => {
  const md = recomputeTotal(note([A, M]));
  assert.match(md, /\*\*Total: 2h30\*\* \(1h confirmed, ~1h30 estimated\)/);
  assert.equal(md.match(/\*\*Total/g)!.length, 1);
});

test("recomputeTotal inserts a Total when it is missing", () => {
  const md = recomputeTotal("# x\n## Time\n\n" + M + "\n## Open todos\n");
  assert.match(md, new RegExp(`${M.replace(/[[\]]/g, "\\$&")}\n\n\\*\\*Total: 1h\\*\\*`));
});

test("confirmEntry strips the marker and fixes Total", () => {
  const md = recomputeTotal(note([A, B]));
  const r = confirmEntry(md, lineOf(md, A), A);
  assert.ok("md" in r);
  assert.ok(r.md.includes("- [duration:: 1h30] [ticket:: BILLING-2881] — 09:00-10:30 migration bug fix\n"));
  assert.match(r.md, /\*\*Total: 2h15\*\* \(1h30 confirmed, ~45min estimated\)/);
});

test("confirmEntry refuses a stale line", () => {
  const md = note([A]);
  const r = confirmEntry(md, lineOf(md, A), B);
  assert.ok("error" in r);
});

test("adjustEntry +1 slot extends the last range and confirms", () => {
  const md = note([A]);
  const r = adjustEntry(md, lineOf(md, A), A, 1);
  assert.ok("md" in r);
  assert.ok(r.md.includes("- [duration:: 1h45] [ticket:: BILLING-2881] — 09:00-10:45 migration bug fix\n"));
  assert.match(r.md, /\*\*Total: 1h45\*\*\n/);
});

test("adjustEntry -1 slot shrinks the last of several ranges, and drops it when empty", () => {
  const L = "- [duration:: 45min] — 09:00-09:30, 13:00-13:15 sync ^auto-qqqqqq";
  const md = note([L]);
  const r = adjustEntry(md, lineOf(md, L), L, -1);
  assert.ok("md" in r);
  assert.ok(r.md.includes("- [duration:: 30min] — 09:00-09:30 sync\n"), timeBody(r.md));
  const L2 = "- [duration:: 15min] — 09:00-09:15 x ^auto-qqqqqq";
  const md2 = note([L2]);
  assert.ok("error" in adjustEntry(md2, lineOf(md2, L2), L2, -1));
});

test("adjustEntry leaves ranges alone when they don't add up to the duration", () => {
  const L = "- [duration:: 2h] — 09:00-10:00 thing ^auto-qqqqqq";
  const md = note([L]);
  const r = adjustEntry(md, lineOf(md, L), L, 1);
  assert.ok("md" in r && r.md.includes("- [duration:: 2h15] — 09:00-10:00 thing\n"));
});

test("adjustEntry works on my own entries without ranges", () => {
  const md = note([M]);
  const r = adjustEntry(md, lineOf(md, M), M, -1);
  assert.ok("md" in r && r.md.includes("- [duration:: 45min] [ticket:: BILLING-1] meeting\n"));
});

test("confirmDay confirms all estimates", () => {
  const md = note([A, B, M]);
  const r = confirmDay(md);
  assert.ok("md" in r);
  assert.ok(!/\^auto-/.test(timeBody(r.md)));
  assert.match(r.md, /\*\*Total: 3h15\*\*\n/);
  assert.equal(r.message, "confirmed 2 entries");
  assert.ok("error" in confirmDay(r.md));
});

test("unaccountedGaps: grid gaps minus slots covered by entries", () => {
  const p = (t: string) => ({ ts: `2026-12-20T${t}:00`, event: "prompt" as const, session_id: "s" });
  const events = [p("09:05"), p("09:20"), p("10:10"), p("12:00"), p("12:40"), { ...p("13:00"), ts: "2026-12-19T13:00:00" }];
  // 09:00,09:15 worked; gap 09:30-10:00 (slots 38,39); 10:00 worked; gap 10:15-12:00 (41..47); 12:00, 12:30 (12:15 bridged)
  assert.deepEqual(unaccountedGaps(events, note([]), "2026-12-20"), [[38, 39], [41, 47]]);
  const covered = note(["- [duration:: 30min] — 10:15-10:45 call"]);
  assert.deepEqual([...coveredSlots(covered)], [41, 42]);
  assert.deepEqual(unaccountedGaps(events, covered, "2026-12-20"), [[38, 39], [43, 47]]);
});

test("scanTodos lists unchecked boxes outside code fences, newest file first", () => {
  const dir = mkdtempSync(join(tmpdir(), "aj-todo-"));
  writeFileSync(join(dir, "2026-12-19-daily.md"), "- [ ] old one\n- [x] done\n```\n- [ ] in fence\n```\n");
  writeFileSync(join(dir, "2026-12-20-daily.md"), "- [ ] call Jan ^auto-abcdef\n");
  mkdirSync(join(dir, "sub"));
  writeFileSync(join(dir, "sub", "2026-12-18-daily.md"), "  * [ ] nested\n");
  assert.deepEqual(scanTodos(dir).map(({ day, text, auto }) => ({ day, text, auto })), [
    { day: "2026-12-20", text: "call Jan", auto: true },
    { day: "2026-12-19", text: "old one", auto: false },
    { day: "2026-12-18", text: "nested", auto: false },
  ]);
});

test("writeIfUnchanged refuses when the file moved on", () => {
  const dir = mkdtempSync(join(tmpdir(), "aj-w-"));
  const f = join(dir, "n.md");
  writeFileSync(f, "a");
  assert.equal(writeIfUnchanged(f, "b", "c"), false);
  assert.equal(writeIfUnchanged(f, "a", "c"), true);
  assert.equal(readFileSync(f, "utf8"), "c");
});

test("collapse state persists per scope", () => {
  const f = join(mkdtempSync(join(tmpdir(), "aj-c-")), "x", "collapsed.json");
  saveCollapsed(f, "acme", new Set(["Notes"]));
  saveCollapsed(f, "other", new Set(["Time"]));
  assert.deepEqual([...loadCollapsed(f, "acme")], ["Notes"]);
  assert.deepEqual([...loadCollapsed(f, "personal")], []);
});

async function until(f: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!f() && Date.now() < end) await sleep(50);
}

test("startRun: success and failure are recorded in files, prompt and env are passed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aj-run-"));
  const fake = join(dir, "claude");
  writeFileSync(fake, `#!/bin/sh\necho "args:$*" >> "${dir}/calls"\necho "skip:$AUTO_JOURNAL_SKIP" >> "${dir}/calls"\ncase "$2" in *fail*) echo "boom" >&2; exit 3;; esac\n`, { mode: 0o755 });
  const runs = join(dir, "runs");
  startRun({ runsDir: runs, scope: "acme", text: "2h BILLING-1 review", cwd: dir, bin: fake });
  startRun({ runsDir: runs, scope: "acme", text: "please fail", cwd: dir, bin: fake });
  await until(() => loadRuns(runs).every((r) => r.status !== "pending"));
  const rs = loadRuns(runs);
  assert.deepEqual(rs.map((r) => r.status).sort(), ["done", "failed"]);
  assert.equal(rs.find((r) => r.status === "failed")!.detail, "exit 3: boom");
  const calls = readFileSync(join(dir, "calls"), "utf8");
  assert.match(calls, /args:-p \/journal acme 2h BILLING-1 review --model sonnet --permission-mode acceptEdits/);
  assert.match(calls, /skip:1/);
});

test("startRun: a missing binary fails instead of hanging", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aj-run-"));
  startRun({ runsDir: dir, scope: "acme", text: "x", cwd: dir, bin: join(dir, "nope") });
  await until(() => loadRuns(dir).every((r) => r.status !== "pending"));
  const [r] = loadRuns(dir);
  assert.equal(r.status, "failed");
  assert.match(r.detail!, /claude not found/);
  assert.ok(existsSync(dir));
});

test("checkTodo checks the box, strips the marker and stamps the date", async () => {
  const { checkTodo, shiftDay } = await import("../model.ts");
  const md = "## Notes\n- [ ] call Jan ^auto-abc123\n- [ ] other";
  const r = checkTodo(md, 1, "- [ ] call Jan ^auto-abc123", "2026-12-20");
  assert.ok("md" in r && r.md === "## Notes\n- [x] call Jan ✅ 2026-12-20\n- [ ] other");
  assert.ok("error" in checkTodo(md, 1, "- [ ] changed", "2026-12-20"));
  assert.equal(shiftDay("2026-03-01", -1), "2026-02-28");
  assert.equal(shiftDay("2026-12-31", 1), "2027-01-01");
});

test("scanTodos returns where each todo lives", () => {
  const dir = mkdtempSync(join(tmpdir(), "aj-todo-"));
  writeFileSync(join(dir, "2026-12-20-daily.md"), "x\n- [ ] here\n");
  const [t] = scanTodos(dir);
  assert.deepEqual({ file: t.file, line: t.line, raw: t.raw }, { file: join(dir, "2026-12-20-daily.md"), line: 1, raw: "- [ ] here" });
});

test("a picked scope is remembered per folder", async () => {
  const { loadPicked, savePicked } = await import("../model.ts");
  const path = join(mkdtempSync(join(tmpdir(), "journal-picked-")), "state", "picked.json");
  assert.equal(loadPicked(path, "/code/misc"), undefined);
  savePicked(path, "/code/misc", "acme");
  savePicked(path, "/code/other", "beta");
  assert.equal(loadPicked(path, "/code/misc"), "acme");
  assert.equal(loadPicked(path, "/code/other"), "beta");
  assert.equal(loadPicked(path, "/code/none"), undefined);
});
