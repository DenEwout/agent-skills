import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { HOME } from "./helpers.ts";

const F = await import("../../plugins/beta/journaler/format.ts");
const R = await import("../../plugins/beta/journaler/run.ts");

const OLD = ["", "- My own finding about [[Sam]]", "- Old auto line ^auto-aaaaaa", "- [x] done thing ✅ 2026-12-21 ^auto-cccccc", ""];

test("notes pass keeps my lines, keeps known ids, marks new lines", () => {
  const r = R.applyNotes(OLD, [
    "- My own finding about [[Sam]]",
    "- Old auto line, rewritten ^auto-aaaaaa",
    "- [x] done thing ✅ 2026-12-21 ^auto-cccccc",
    "- [ ] Ask Sam for prod write access",
  ], new Set());
  assert.equal(r.error, undefined);
  assert.equal(r.lines[1], "- My own finding about [[Sam]]");
  assert.equal(r.lines[2], "- Old auto line, rewritten ^auto-aaaaaa");
  assert.match(r.lines[4], /^- \[ \] Ask Sam for prod write access \^auto-[a-z0-9]{6}$/);
});

test("notes pass is rejected when it changes or drops my line or a checked task", () => {
  assert.match(R.applyNotes(OLD, ["- My own finding about Sam", "- [x] done thing ✅ 2026-12-21 ^auto-cccccc"], new Set()).error!, /my line/);
  assert.match(R.applyNotes(OLD, ["- My own finding about [[Sam]]"], new Set()).error!, /checked task/);
  // A model echoing a user line with a marker of its own does not adopt it.
  assert.ok(R.applyNotes(OLD, ["- My own finding about [[Sam]] ^auto-zzzzzz", "- [x] done thing ✅ 2026-12-21 ^auto-cccccc"], new Set()).error);
});

test("fallback append keeps the old section and adds only new lines", () => {
  const lines = R.appendNotes(OLD, ["- Old auto line", "- Something new"], new Set());
  assert.deepEqual(lines.slice(0, 4), OLD.slice(0, 4));
  assert.match(lines[4], /^- Something new \^auto-/);
  assert.equal(lines.length, 6);
});

test("readDelta reads complete lines from an offset and skips tool results, sidechains and meta", () => {
  const dir = mkdtempSync(join(HOME, "tr-"));
  const p = join(dir, "t.jsonl");
  const rows = [
    { type: "user", timestamp: "2026-12-21T09:00:00Z", message: { content: "Fix the DOCS bug" } },
    { type: "assistant", timestamp: "2026-12-21T09:01:00Z", message: { content: [{ type: "text", text: "Looking." }, { type: "tool_use", name: "Bash", input: { command: "mvn test" } }] } },
    { type: "user", timestamp: "2026-12-21T09:01:30Z", message: { content: [{ type: "tool_result", content: "huge output" }] } },
    { type: "user", timestamp: "2026-12-21T09:02:00Z", isSidechain: true, message: { content: "subagent" } },
    { type: "user", timestamp: "2026-12-21T09:02:00Z", isMeta: true, message: { content: "meta" } },
    { type: "api-request-blob", message: { content: [{ type: "text", text: "system prompt" }] } },
  ];
  writeFileSync(p, rows.map((r) => JSON.stringify(r)).join("\n") + "\n" + '{"type":"user","timestamp":"2026-12-21T09:03:00Z","mess');
  const r = R.readDelta(p, 0);
  assert.deepEqual(r.turns.map((t) => `${t.role}: ${t.text}`), ["user: Fix the DOCS bug", "assistant: Looking.", "tool: Bash mvn test"]);
  appendFileSync(p, 'age":{"content":"next"}}\n');
  const r2 = R.readDelta(p, r.end);
  assert.deepEqual(r2.turns.map((t) => t.text), ["next"]);
  assert.equal(R.readDelta(p, r2.end).turns.length, 0);
});

test("parseAnswer unwraps --output-format json and tolerates a code fence", () => {
  const inner = { time: [], notes: null };
  assert.deepEqual(R.parseAnswer(JSON.stringify({ type: "result", result: "```json\n" + JSON.stringify(inner) + "\n```" })), inner);
  assert.throws(() => R.parseAnswer(JSON.stringify({ type: "result", is_error: true, result: "overloaded" })), /claude error/);
});

test("marker regex in format.ts matches what the journaler writes", () => {
  const ids = new Set<string>();
  const line = R.appendNotes([""], ["- x"], ids)[1];
  assert.ok(F.isAuto(line));
  assert.equal(R.markerId(line), [...ids][0]);
});

test("open tasks the model nests are written as top-level bullets", () => {
  const r = R.applyNotes([""], ["- Finding about the pool", "  - [ ] Ask [[Sam]] to requeue the batches"], new Set());
  assert.equal(r.error, undefined);
  assert.match(r.lines[2], /^- \[ \] Ask \[\[Sam\]\] to requeue the batches \^auto-/);
});
