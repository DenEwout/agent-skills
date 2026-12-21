import { test } from "node:test";
import { tmp } from "./world.ts";
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  appendUsage, classify, diffSnapshot, formatSize, type LiveIndex, type Marks, mentions, newOrphans, orphanNotice,
  type Project, readMarks, readUsage, resolveUser, sectionOf, snapshotOf, statePaths, takeNewOrphans, type UsageRecord,
  usersOf, withLock,
} from "../format.ts";

const proj = (name: string, o: Partial<Project> = {}): Project => ({
  name, running: 2, total: 2, working_dir: `/code/repo/e2e`, config_files: [], started_at: "2026-12-20T10:00:00Z", memory: 1 << 30, ...o,
});
const r = (project: string, id: string, o: Partial<UsageRecord> = {}): UsageRecord => ({
  ts: "2026-12-20T11:00:00Z", event: "started", project, session_id: `s-${id}`, pane: { id, label: id }, cwd: "/code", ...o,
});
const NO_MARKS: Marks = { notified: {}, kept: {} };

test("mentions: project name as a word, its folder, or a repo-level e2e command", () => {
  const p = { name: "invoicing-e2e", working_dir: "/code/heff/e2e" };
  assert.ok(mentions(p, "docker compose -p invoicing-e2e logs", "/x"));
  assert.ok(!mentions(p, "docker compose -p invoicing-e2e-old logs", "/x"), "a longer name is another project");
  assert.ok(mentions(p, "ls /code/heff/e2e", "/x"));
  assert.ok(mentions(p, "make up", "/code/heff/e2e"));
  assert.ok(mentions(p, "./run-e2e.sh", "/code/heff"), "repo root plus a keyword");
  assert.ok(!mentions(p, "mvn test", "/code/heff"), "repo root without a keyword");
  assert.ok(!mentions(p, "docker ps", "/code/invoicing"), "a sibling folder with a shared prefix");
});

test("diffSnapshot: started, touched, removed; nothing starts without a previous snapshot", () => {
  const prev = snapshotOf([proj("a", { running: 0 }), proj("b"), proj("gone")], new Date());
  const now = [proj("a"), proj("b"), proj("c")];
  assert.deepEqual(diffSnapshot(prev, now, "docker compose up", "/elsewhere").map((x) => `${x.event} ${x.project}`),
    ["started a", "started c", "removed gone"]);
  assert.deepEqual(diffSnapshot(prev, now, "docker compose -p b logs", "/elsewhere").map((x) => `${x.event} ${x.project}`),
    ["started a", "touched b", "started c", "removed gone"]);
  // restarted: a later start time is a new start
  assert.deepEqual(diffSnapshot(prev, [proj("b", { started_at: "2026-12-20T12:00:00Z" })], "x", "/e").map((x) => x.event), ["started", "removed", "removed"]);
  // first run ever: stacks already up stay unattributed, but a command can still touch them
  assert.deepEqual(diffSnapshot(undefined, now, "docker compose -p c ps", "/e").map((x) => `${x.event} ${x.project}`), ["touched c"]);
});

test("usersOf: started and touched records since this start, one entry per pane", () => {
  const p = proj("a");
  const recs = [
    r("a", "w1:p1", { ts: "2026-12-20T09:00:00Z" }), // before this start
    r("a", "w1:p2"), r("a", "w1:p2", { event: "touched", ts: "2026-12-20T11:30:00Z" }),
    r("a", "w1:p3", { event: "removed" }), r("b", "w1:p4"),
  ];
  const u = usersOf(p, recs);
  assert.deepEqual(u.map((x) => [x.id, x.last_seen]), [["w1:p2", "2026-12-20T11:30:00Z"]]);
});

test("resolveUser: pane with an agent, followed by session after a move, unknown when herdr is unreachable", () => {
  const u = { id: "w1:p2", label: "old", session_id: "s-1", last_seen: "" };
  assert.equal(resolveUser(u, [{ pane_id: "w1:p2", agent: "claude", label: "now" }]).live, true);
  assert.equal(resolveUser(u, [{ pane_id: "w1:p2", label: "shell again" }]).live, false, "the agent left the pane");
  const moved = resolveUser(u, [{ pane_id: "w9:p1", agent: "claude", agent_session: { value: "s-1" }, label: "moved" }]);
  assert.deepEqual([moved.live, moved.id, moved.label], [true, "w9:p1", "moved"]);
  assert.equal(resolveUser(u, []).live, false);
  assert.equal(resolveUser(u, null).live, null);
});

test("sectionOf: the orphan rule", () => {
  const live = (v: boolean | null) => ({ id: "p", label: "", session_id: "", last_seen: "", live: v });
  assert.equal(sectionOf(proj("a", { running: 0 }), [live(false)], NO_MARKS), "stopped");
  assert.equal(sectionOf(proj("a"), [], NO_MARKS), "unattributed");
  assert.equal(sectionOf(proj("a"), [live(false), live(true)], NO_MARKS), "in-use");
  assert.equal(sectionOf(proj("a"), [live(false), live(null)], NO_MARKS), "in-use", "unknown is never gone");
  assert.equal(sectionOf(proj("a"), [live(false)], NO_MARKS), "orphans");
  assert.equal(sectionOf(proj("a"), [live(false)], { notified: {}, kept: { a: "2026-12-20T10:00:00Z" } }), "kept");
  assert.equal(sectionOf(proj("a"), [live(false)], { notified: {}, kept: { a: "2026-12-19T10:00:00Z" } }), "orphans", "kept was for an earlier start");
});

test("takeNewOrphans: told once per start, again after a restart", () => {
  const d = tmp("stacks-fmt-");
  const paths = statePaths({ HERDR_STACKS_STATE_DIR: d });
  const idx: LiveIndex = [];
  const c1 = classify([proj("a"), proj("b")], [r("a", "w1:p1"), r("b", "w1:p2")], idx, readMarks(paths.marks));
  assert.deepEqual(takeNewOrphans(c1, paths).map((x) => x.project.name), ["a", "b"]);
  assert.deepEqual(takeNewOrphans(c1, paths), []);
  const c2 = classify([proj("a", { started_at: "2026-12-20T10:30:00Z" })], [r("a", "w1:p1")], idx, readMarks(paths.marks));
  assert.deepEqual(newOrphans(c2, readMarks(paths.marks)).map((x) => x.project.name), ["a"]);
  assert.deepEqual(orphanNotice(c2[0]), { title: "stacks: a has no users", body: "1.0G in use · open the stacks panel: s stop, d down, x keep" });
});

test("usage log: append and read back, torn lines skipped", () => {
  const d = tmp("stacks-fmt-");
  const p = join(d, "sub", "usage.jsonl");
  assert.deepEqual(readUsage(p), []);
  appendUsage(p, [r("a", "x")]);
  writeFileSync(p, `${JSON.stringify(r("a", "x"))}\n{"ts":`, { flag: "w" });
  appendUsage(p, [r("b", "y")]);
  assert.deepEqual(readUsage(p).map((x) => x.project), ["a"], "the torn line glued to the next one is skipped as a whole");
});

test("withLock: runs, releases, and takes over a stale lock", () => {
  const d = tmp("stacks-lock-");
  const lock = join(d, "l");
  assert.equal(withLock(lock, () => 42), 42);
  assert.ok(!existsSync(lock));
  writeFileSync(lock, "");
  assert.equal(withLock(lock, () => "late", 100, 30_000), "late", "gives up waiting and runs anyway");
  assert.equal(withLock(lock, () => "stale", 5000, 0), "stale");
});

test("formatSize", () => {
  assert.equal(formatSize(512 * 1024 * 1024), "512M");
  assert.equal(formatSize(4.1 * 1024 ** 3), "4.1G");
  assert.equal(formatSize(0), "0M");
});
