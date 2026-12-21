import { test } from "node:test";
import assert from "node:assert/strict";
import { at } from "./helpers.ts";

const F = await import("../../plugins/beta/journaler/format.ts");
const R = await import("../../plugins/beta/journaler/run.ts");

const DAY = "2026-12-21";
const prompt = (hhmm: string, session = "a") => ({ ts: at(DAY, hhmm).toISOString(), event: "prompt" as const, session_id: session, cwd: "/x" });
const L = (s: number) => F.slotLabel(s);

test("rangesToSlots and slotsToRanges round-trip", () => {
  assert.deepEqual(R.rangesToSlots(["09:00-10:00"]), [36, 37, 38, 39]);
  assert.deepEqual(R.rangesToSlots(["09:10-09:20"]), [36, 37]);
  assert.deepEqual(R.rangesToSlots(["23:45-24:00"]), [95]);
  assert.deepEqual(R.slotsToRanges([36, 37, 39, 40, 95]), ["09:00-09:30", "09:45-10:15", "23:45-24:00"]);
});

test("worked slots are assigned once even with parallel sessions; durations come from slot counts", () => {
  const grid = F.buildGrid([prompt("09:05", "a"), prompt("09:06", "b"), prompt("09:20", "b"), prompt("09:50", "a")]);
  // 09:00, 09:15 worked; 09:30 bridged; 09:45 worked
  const plan = R.planTime(["", "**Total: 0min**", ""], grid, at(DAY, "10:00"));
  assert.deepEqual(plan.toAssign.map(L), ["09:00", "09:15", "09:30", "09:45"]);
  const r = R.applyTime(["", "**Total: 0min**", ""], plan, [
    { id: null, ticket: "BILLING-1", text: "bug fix", slots: ["09:00", "09:15", "09:30"] },
    { id: null, ticket: null, text: "review", slots: ["09:00", "09:45", "13:00"] }, // 09:00 taken, 13:00 not worked
  ]);
  const entries = r.lines.map(F.parseTimeEntry).filter(Boolean);
  assert.equal(entries.length, 2);
  assert.equal(entries[0]!.minutes, 45);
  assert.deepEqual(entries[0]!.ranges, ["09:00-09:45"]);
  assert.equal(entries[0]!.ticket, "BILLING-1");
  assert.equal(entries[1]!.minutes, 15);
  assert.ok(entries.every((e) => e!.auto));
  assert.ok(r.lines.includes("**Total: 1h** (0min confirmed, ~1h estimated)"));
  assert.deepEqual(r.unassigned, []);
});

test("a gap of two empty slots is not worked and never assigned", () => {
  const grid = F.buildGrid(["09:00", "09:45"].map((t) => prompt(t)));
  const plan = R.planTime([""], grid, at(DAY, "12:00"));
  assert.deepEqual(plan.toAssign.map(L), ["09:00", "09:45"]);
  const r = R.applyTime([""], plan, [{ text: "x", slots: ["09:00", "09:15", "09:30", "09:45"] }]);
  assert.ok(r.lines.some((l) => l.includes("[duration:: 30min] — 09:00-09:15, 09:45-10:00 x ^auto-")));
});

test("frozen slots of an estimated entry stay; open slots are reassigned; confirmed slots never", () => {
  const time = [
    "",
    "- [duration:: 30min] [ticket:: BILLING-1] — 09:00-09:30 bug fix ^auto-aaaaaa",
    "- [duration:: 15min] — 09:30-09:45 call with Sam",
    "- [duration:: 30min] — 09:45-10:15 docs ^auto-bbbbbb",
    "",
    "**Total: 1h15** (15min confirmed, ~1h estimated)",
    "",
  ];
  const grid = F.buildGrid(["09:00", "09:15", "09:30", "09:45", "10:00", "10:15"].map((t) => prompt(t)));
  // now 10:20: slot 10:15 is current, 10:00 the one before: both open. 09:45 is frozen.
  const plan = R.planTime(time, grid, at(DAY, "10:20"));
  assert.deepEqual(plan.toAssign.map(L), ["10:00", "10:15"]);
  assert.deepEqual(plan.auto.map((a) => [a.id, a.slots.map(L)]), [["auto-aaaaaa", ["09:00", "09:15"]], ["auto-bbbbbb", ["09:45"]]]);
  const r = R.applyTime(time, plan, [{ id: "auto-aaaaaa", slots: ["10:00", "10:15", "09:30"] }]);
  const lines = r.lines.filter((l) => l.startsWith("- "));
  assert.deepEqual(lines, [
    "- [duration:: 15min] — 09:30-09:45 call with Sam",
    "- [duration:: 1h] [ticket:: BILLING-1] — 09:00-09:30, 10:00-10:30 bug fix ^auto-aaaaaa",
    "- [duration:: 15min] — 09:45-10:00 docs ^auto-bbbbbb",
  ]);
  assert.ok(r.lines.includes("**Total: 1h30** (15min confirmed, ~1h15 estimated)"));
  assert.equal(F.ownershipViolation(time.join("\n"), r.lines.join("\n")), undefined);
});

test("slots the model leaves out are reported, skipped slots are remembered", () => {
  const grid = F.buildGrid(["09:00", "09:15"].map((t) => prompt(t)));
  const plan = R.planTime([""], grid, at(DAY, "12:00"));
  const r = R.applyTime([""], plan, [], ["09:00"]);
  assert.deepEqual(r.skipped.map(L), ["09:00"]);
  assert.deepEqual(r.unassigned.map(L), ["09:15"]);
  assert.deepEqual(R.planTime([""], grid, at(DAY, "12:00"), r.skipped).toAssign.map(L), ["09:15"]);
});

test("Total with only confirmed time has no split", () => {
  const time = ["", "- [duration:: 2h] [ticket:: X-1] — migration", ""];
  const plan = R.planTime(time, F.buildGrid([]), at(DAY, "12:00"));
  const r = R.applyTime(time, plan);
  assert.deepEqual(r.lines, ["", "- [duration:: 2h] [ticket:: X-1] — migration", "", "**Total: 2h**", ""]);
});

test("a lone slot between two slots of one entry joins that entry; frozen and confirmed slots never move", () => {
  // The fragmented shape seen in the real run: A A B A B | gap | A A
  const grid = F.buildGrid(["18:00", "18:15", "18:45", "19:00", "19:45", "20:00"].map((t) => prompt(t))); // 18:30 bridged
  const plan = R.planTime([""], grid, at(DAY, "20:10"));
  const r = R.applyTime([""], plan, [
    { ticket: "BILLING-2881", text: "migration fix", slots: ["18:00", "18:15", "18:45", "19:45", "20:00"] },
    { ticket: null, text: "review PR 412", slots: ["18:30", "19:00"] },
  ]);
  const entries = r.lines.map(F.parseTimeEntry).filter(Boolean);
  assert.deepEqual(entries.map((e) => [e!.ranges, e!.minutes]), [
    [["18:00-19:00", "19:45-20:15"], 90],
    [["19:00-19:15"], 15],
  ]);

  // A lone slot with its own, different ticket stays where the model put it.
  const r2 = R.applyTime([""], plan, [
    { ticket: "BILLING-2881", text: "migration fix", slots: ["18:00", "18:15", "18:45", "19:00"] },
    { ticket: "BILLING-2900", text: "hotfix", slots: ["18:30"] },
  ]);
  assert.ok(r2.lines.some((l) => l.includes("[ticket:: BILLING-2900] — 18:30-18:45 hotfix")));

  // Frozen neighbours may absorb an open lone slot, but a frozen lone slot never moves.
  const time = ["", "- [duration:: 15min] — 18:15-18:30 review ^auto-bbbbbb", "- [duration:: 30min] — 18:00-18:15, 18:30-18:45 fix ^auto-aaaaaa", ""];
  const g3 = F.buildGrid(["18:00", "18:15", "18:30"].map((t) => prompt(t)));
  const p3 = R.planTime(time, g3, at(DAY, "20:00"));
  assert.deepEqual(p3.toAssign, []);
  const r3 = R.applyTime(time, p3, []);
  assert.ok(r3.lines.includes("- [duration:: 15min] — 18:15-18:30 review ^auto-bbbbbb"));
});

test("estimated time text is tidied to the user's style", () => {
  assert.equal(R.tidyTimeText("Fix stale SQL connections for BILLING-2881.", "BILLING-2881"), "fix stale SQL connections");
  assert.equal(R.tidyTimeText("BILLING-2881: Migration bug fix", "BILLING-2881"), "migration bug fix");
  assert.equal(R.tidyTimeText("DOCS migration", undefined), "DOCS migration");
  assert.equal(R.tidyTimeText("GeoJSON export review.", undefined), "GeoJSON export review");
  const grid = F.buildGrid([prompt("09:00")]);
  const r = R.applyTime([""], R.planTime([""], grid, at(DAY, "12:00")), [{ ticket: "BILLING-1", text: "Review of BILLING-1 PR.", slots: ["09:00"] }]);
  assert.ok(r.lines.some((l) => /^- \[duration:: 15min\] \[ticket:: BILLING-1\] — 09:00-09:15 review of PR \^auto-/.test(l)));
});
