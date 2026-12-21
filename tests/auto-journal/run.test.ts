import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { HOME, SCOPE, at, fakeClaude } from "./helpers.ts";

const F = await import("../../plugins/beta/journaler/format.ts");
const R = await import("../../plugins/beta/journaler/run.ts");

const claude = fakeClaude("run");
process.env.AUTO_JOURNAL_RETRY_WAITS = "0,0";
const DAY = "2026-12-21";
const TR = join(HOME, "transcripts");
mkdirSync(TR, { recursive: true });

function reset() {
  rmSync(F.STATE_DIR, { recursive: true, force: true });
  rmSync(SCOPE.vault, { recursive: true, force: true });
  rmSync(claude.calls, { force: true });
}
function activity(day: string, rows: [string, string, string?][]) {
  const p = F.activityPath("acme", day);
  mkdirSync(dirname(p), { recursive: true });
  for (const [hhmm, session, event = "prompt"] of rows)
    appendFileSync(p, JSON.stringify({ ts: at(day, hhmm).toISOString(), event, session_id: session, cwd: join(SCOPE.codeDirs[0], "billing"),
      branch: session === "a" ? "feature/BILLING-2881-migration" : "main", transcript_path: join(TR, `${session}.jsonl`) }) + "\n");
}
function transcript(session: string, rows: [string, string][], day = DAY) {
  for (const [hhmm, text] of rows)
    appendFileSync(join(TR, `${session}.jsonl`), JSON.stringify({ type: "user", timestamp: at(day, hhmm).toISOString(), message: { content: text } }) + "\n");
}
const calls = () => (existsSync(claude.calls) ? readFileSync(claude.calls, "utf8").split("---END---").length - 1 : 0);
const note = (day = DAY) => readFileSync(F.notePath(SCOPE as any, day), "utf8");

test("first run creates the note with estimated entries, Total split and marked notes", async () => {
  reset(); rmSync(TR, { recursive: true, force: true }); mkdirSync(TR);
  activity(DAY, [["09:05", "a"], ["09:10", "b"], ["09:20", "a"], ["09:50", "a"], ["10:01", "a", "stop"]]);
  transcript("a", [["09:05", "Fix the migration bug for BILLING-2881"], ["09:20", "Root cause: stale pool entry"]]);
  transcript("b", [["09:10", "Review PR 42"]]);
  claude.set({
    time: [{ id: null, ticket: "BILLING-2881", text: "migration bug fix", slots: ["09:00", "09:15", "09:30", "09:45"] }],
    skip: [],
    notes: ["- Migration failure is a stale connection-pool entry", "- [ ] Ask [[Sam]] for prod write access"],
  });
  const res = await R.run(SCOPE as any, { now: at(DAY, "10:05") });
  assert.deepEqual(res.map((r) => [r.day, r.wrote]), [[DAY, true]]);
  const md = note();
  assert.match(md, /- \[duration:: 1h\] \[ticket:: BILLING-2881\] — 09:00-10:00 migration bug fix \^auto-[a-z0-9]{6}\n/);
  assert.match(md, /\*\*Total: 1h\*\* \(0min confirmed, ~1h estimated\)/);
  assert.match(md, /- Migration failure is a stale connection-pool entry \^auto-/);
  assert.match(md, /## Open todos\n\n```dataview\nTASK\nFROM "Notes\/Work\/ACME\/Journal"/);
  const prompt = readFileSync(claude.calls, "utf8");
  assert.match(prompt, /09:00 s1, s2/); // both parallel sessions listed for one slot
  assert.match(prompt, /09:30 \(bridged\)/);
  assert.match(prompt, /Review PR 42/);
  const state = JSON.parse(readFileSync(F.journalerStatePath("acme"), "utf8"));
  assert.ok(state.finishedAt);
  assert.ok(state.transcriptOffsets.a > 0);
});

test("a run with nothing new makes no model call; my lines survive later runs", async () => {
  const before = calls();
  // I add my own lines in Obsidian, and confirm nothing.
  const md = note().replace("## Notes\n\n", "## Notes\n\n- my own line\n").replace("## Time\n\n", "## Time\n\n- [duration:: 30min] — 11:00-11:30 meeting\n");
  writeFileSync(F.notePath(SCOPE as any, DAY), md);
  const res = await R.run(SCOPE as any, { now: at(DAY, "12:00") });
  assert.equal(calls(), before);
  assert.equal(res[0].wrote, true); // Total fixed
  assert.match(note(), /\*\*Total: 1h30\*\* \(30min confirmed, ~1h estimated\)/);
  assert.match(note(), /- my own line\n/);
});

test("write race: a line the popup confirmed during the model call stays mine", async () => {
  activity(DAY, [["12:05", "a"], ["12:20", "a"]]);
  transcript("a", [["12:05", "Continue"], ["12:20", "More"]]);
  const path = F.notePath(SCOPE as any, DAY);
  const autoLine = note().split("\n").find((l) => l.includes("migration bug fix"))!;
  const id = R.markerId(autoLine)!;
  claude.set({ time: [{ id, slots: ["12:00", "12:15"], text: "migration bug fix, renamed" }], notes: null });
  // The popup strips the marker (confirms) right before the journaler renames its file.
  let fired = false;
  const res = await R.journalDay(SCOPE as any, DAY, at(DAY, "12:25"), R.loadState("acme"), new Map(), {
    beforeRename: () => {
      if (fired) return;
      fired = true;
      writeFileSync(path, readFileSync(path, "utf8").replace(autoLine, F.stripMarker(autoLine)));
    },
  });
  assert.equal(res.wrote, true);
  assert.match(res.reason, /re-applying/);
  const md = note();
  assert.ok(md.includes(F.stripMarker(autoLine) + "\n"), "confirmed line kept verbatim");
  assert.ok(!md.includes(`^${id}`), "journaler did not resurrect the confirmed entry under its old id");
  assert.match(md, /- \[duration:: 30min\] — 12:00-12:30 migration bug fix, renamed \^auto-/);
  assert.match(md, /\*\*Total: 2h\*\* \(1h30 confirmed, ~30min estimated\)/);
});

test("ownership check rejects a write that would change an unmarked line", () => {
  const path = F.notePath(SCOPE as any, DAY);
  const before = note();
  const r = R.commitNote(path, before, (cur) => ({ after: cur.replace("- my own line", "- my own line, edited"), skipped: [], messages: [] }));
  assert.equal(r.wrote, false);
  assert.match(r.reason, /ownership/);
  assert.equal(note(), before);
});

test("a session spanning midnight contributes to each day's note", async () => {
  reset(); rmSync(TR, { recursive: true, force: true }); mkdirSync(TR);
  const D1 = "2026-12-22", D2 = "2026-12-23";
  activity(D1, [["23:30", "a"], ["23:50", "a"]]);
  activity(D2, [["00:05", "a"], ["00:20", "a"]]);
  transcript("a", [["23:30", "late night fix"], ["23:50", "still going"]], D1);
  transcript("a", [["00:05", "after midnight"], ["00:20", "done"]], D2);
  // The fake answers both days with the same labels; only the day's own slots can be used.
  claude.set({ time: [{ id: null, text: "late fix", slots: ["23:30", "23:45", "00:00", "00:15"] }], notes: null });
  const res = await R.run(SCOPE as any, { now: at(D2, "00:25") });
  assert.deepEqual(res.map((r) => [r.day, r.wrote]), [[D1, true], [D2, true]]);
  assert.match(note(D1), /\[duration:: 30min\] — 23:30-24:00 late fix/);
  assert.match(note(D2), /\[duration:: 30min\] — 00:00-00:30 late fix/);
  const prompts = readFileSync(claude.calls, "utf8").split("---END---");
  assert.ok(prompts[0].includes("late night fix") && !prompts[0].includes("after midnight"));
  assert.ok(prompts[1].includes("after midnight") && !prompts[1].includes("late night fix"));
});

test("model failure leaves offsets alone so nothing is lost", async () => {
  reset(); rmSync(TR, { recursive: true, force: true }); mkdirSync(TR);
  activity(DAY, [["09:05", "a"]]);
  transcript("a", [["09:05", "x"]]);
  writeFileSync(claude.out, "not json at all");
  const res = await R.run(SCOPE as any, { now: at(DAY, "09:10") }).catch((e) => e);
  // askClaude retries with backoff; it must eventually fail rather than write garbage.
  assert.ok(Array.isArray(res) && res[0].reason.startsWith("failed"));
  const state = JSON.parse(readFileSync(F.journalerStatePath("acme"), "utf8"));
  assert.equal(state.transcriptOffsets.a, undefined);
}, );
