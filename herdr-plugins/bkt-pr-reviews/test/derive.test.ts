import assert from "node:assert/strict";
import { test } from "node:test";
import { deriveNeed, headSince, mentionsIn, needsOlderActivity, normalizeActivity, sameCommit } from "../derive.ts";
import { ANN, BOB, ME, approval, changes, comment, update } from "./fixtures.ts";

const T = (h: number) => `2026-12-18T${String(h).padStart(2, "0")}:00:00+00:00`;
const pr = (o: Partial<{ author: any; reviewer: boolean; head: string }> = {}) =>
  ({ author: { uuid: (o.author ?? ANN).uuid }, reviewer: o.reviewer ?? true, head: o.head ?? "bbbbbbbbbbbb", created_on: T(1) });

test("mentionsIn: account ids in Cloud mention markup, deduplicated", () => {
  assert.deepEqual(mentionsIn("hi @{557058:me} and @{712020:x-y}, again @{557058:me}"), ["557058:me", "712020:x-y"]);
  assert.deepEqual(mentionsIn("mail me@example.com or @me, {not} @{ spaced }"), []);
  assert.deepEqual(mentionsIn(undefined), []);
});

test("normalizeActivity: newest first, deleted comments and unknown entries dropped", () => {
  const ev = normalizeActivity([
    update(T(2), "aaaaaaaaaaaa"), comment(T(5), BOB, "@{557058:me} look"), comment(T(6), BOB, "gone", true),
    approval(T(4), BOB), changes(T(3), BOB), { pull_request: {} },
  ]);
  assert.deepEqual(ev.map((e) => e.kind), ["comment", "approval", "changes_requested", "update"]);
  assert.deepEqual(ev[0].mentions, ["557058:me"]);
  assert.equal(ev[3].hash, "aaaaaaaaaaaa");
});

test("sameCommit and headSince: short and long hashes, oldest update carrying the head", () => {
  assert.ok(sameCommit("abc123", "abc123def456"));
  assert.ok(!sameCommit("abc124", "abc123def456"));
  const ev = normalizeActivity([update(T(1), "aaaa"), update(T(3), "bbbb"), update(T(4), "bbbb")]);
  assert.equal(headSince(ev, "bbbbcccc"), T(3));
  assert.equal(headSince(ev, "zzzz"), undefined);
});

test("review request: never acted", () => {
  const ev = normalizeActivity([update(T(1), "bbbbbbbbbbbb")]);
  assert.deepEqual(deriveNeed(pr(), ev, ME), { section: "review", reason: "review requested", since: T(1), by: undefined });
});

test("review request: acted after the latest commit → nothing; new commits after my action → re-review", () => {
  const base = [update(T(1), "aaaaaaaaaaaa"), approval(T(2), ME)];
  assert.equal(deriveNeed(pr({ head: "aaaaaaaaaaaa" }), normalizeActivity(base), ME), undefined);
  const after = normalizeActivity([...base, update(T(3), "bbbbbbbbbbbb")]);
  assert.deepEqual(deriveNeed(pr(), after, ME), { section: "review", reason: "new commits", since: T(3), rereview: true, by: undefined });
  // a comment or a change request counts as acting too
  for (const act of [comment(T(4), ME, "ok"), changes(T(4), ME)])
    assert.equal(deriveNeed(pr(), normalizeActivity([...base, update(T(3), "bbbbbbbbbbbb"), act]), ME), undefined);
});

test("review request: a reviewer-list change without a push doesn't make it a re-review", () => {
  // updates carry the same head hash: the head appeared at T1, before my approval
  const ev = normalizeActivity([update(T(1), "bbbbbbbbbbbb"), approval(T(2), ME), update(T(3), "bbbbbbbbbbbb")]);
  assert.equal(deriveNeed(pr(), ev, ME), undefined);
});

test("mention: unanswered vs answered, own mentions ignored, not a reviewer", () => {
  const p = pr({ reviewer: false });
  const asked = [update(T(1), "bbbbbbbbbbbb"), comment(T(2), BOB, "@{557058:me} what do you think?")];
  assert.deepEqual(deriveNeed(p, normalizeActivity(asked), ME),
    { section: "mention", reason: "mentioned by Bob", since: T(2), by: "Bob Reviewer" });
  assert.equal(deriveNeed(p, normalizeActivity([...asked, comment(T(3), ME, "fine")]), ME), undefined);
  assert.equal(deriveNeed(p, normalizeActivity([update(T(1), "bbbbbbbbbbbb"), comment(T(2), ME, "@{557058:me} note to self")]), ME), undefined);
  // answered before a newer mention: the newer one counts
  const again = [...asked, comment(T(3), ME, "fine"), comment(T(4), BOB, "@{557058:me} one more")];
  assert.equal(deriveNeed(p, normalizeActivity(again), ME)?.since, T(4));
});

test("mention on a PR I already reviewed shows under mentions", () => {
  const ev = normalizeActivity([update(T(1), "bbbbbbbbbbbb"), approval(T(2), ME), comment(T(3), BOB, "@{557058:me} why?")]);
  assert.equal(deriveNeed(pr(), ev, ME)?.section, "mention");
});

test("my PRs: feedback after my last comment or push", () => {
  const mine = pr({ author: ME, reviewer: false });
  const ev = [update(T(1), "aaaaaaaaaaaa", ME), comment(T(2), BOB, "rename this"), changes(T(3), BOB)];
  const n = deriveNeed({ ...mine, head: "aaaaaaaaaaaa" }, normalizeActivity(ev), ME)!;
  assert.equal(n.section, "mine");
  assert.equal(n.reason, "changes requested, 1 comment");
  assert.equal(n.since, T(2));
  assert.equal(n.by, "Bob Reviewer");
  // I replied: handled
  assert.equal(deriveNeed({ ...mine, head: "aaaaaaaaaaaa" }, normalizeActivity([...ev, comment(T(4), ME, "done")]), ME), undefined);
  // I pushed: handled
  assert.equal(deriveNeed({ ...mine, head: "cccccccccccc" }, normalizeActivity([...ev, update(T(4), "cccccccccccc", ME)]), ME), undefined);
  // approvals alone are not feedback that needs me
  assert.equal(deriveNeed({ ...mine, head: "aaaaaaaaaaaa" }, normalizeActivity([update(T(1), "aaaaaaaaaaaa", ME), approval(T(2), BOB)]), ME), undefined);
});

test("my PRs win over mentions on the same PR", () => {
  const ev = normalizeActivity([update(T(1), "aaaaaaaaaaaa", ME), comment(T(2), BOB, "@{557058:me} see this")]);
  assert.equal(deriveNeed(pr({ author: ME, reviewer: false, head: "aaaaaaaaaaaa" }), ev, ME)?.section, "mine");
});

test("needsOlderActivity: stop paging once the push of the head is behind us", () => {
  assert.ok(needsOlderActivity(normalizeActivity([update(T(3), "bbbb")]), "bbbb"));
  assert.ok(!needsOlderActivity(normalizeActivity([update(T(3), "bbbb"), update(T(1), "aaaa")]), "bbbb"));
});
