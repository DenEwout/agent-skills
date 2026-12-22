// The shared actions behind the JSON CLI and the terminal view, on a sample data dir with fake hosts.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SAMPLE_NOW, writeSample } from "./sample.ts";

const dir = mkdtempSync(join(tmpdir(), "bkt-backend-"));
process.env.BKT_PR_REVIEWS_STATE = dir; // poller.ts reads it on import
const backend = await import("../backend.ts");
const { defaults } = await import("../config.ts");
const { readReview, updateReview } = await import("../reviews.ts");

function fresh() {
  const d = mkdtempSync(join(tmpdir(), "bkt-backend-"));
  writeSample(d);
  const calls = { schedule: 0, poll: 0 };
  const ctx = backend.context({
    dataDir: d, cfg: { ...defaults(), workspace: "acme" }, host: "hc", now: () => Date.parse(SAMPLE_NOW),
    schedule: () => calls.schedule++, poll: () => (calls.poll++, { started: false }),
    hostDeps: { run: async (_c, a) => (a[0] === "get" ? JSON.stringify({ state: "live", status: "idle" }) : "{}"), herdrCall: async () => { throw new Error("no herdr"); } },
  });
  return { ctx, calls };
}

test("state: v 1, stable item ids, sections in order, actions per item", async () => {
  const { ctx } = fresh();
  const st = await backend.state(ctx);
  assert.equal(st.v, 1);
  assert.equal(st.poller.running, false);
  assert.equal(st.poller.ageSeconds, 120, "sample polled at 11:58, now 12:00");
  assert.deepEqual(st.sections.map((s) => s.id), ["review", "mention", "mine"]);
  const items = st.sections.flatMap((s) => s.items);
  assert.ok(items.every((i) => /^acme\/[\w-]+#\d+$/.test(i.id)));
  const i412 = items.find((i) => i.id === "acme/billing-api#412")!;
  assert.deepEqual(i412.actions, ["start", "queue", "open"]);
  assert.equal(i412.status, "new");
  assert.ok(items.find((i) => i.id === "acme/portal#88")!.actions.includes("cleanup"), "a queued review can be cleaned up");
  assert.equal(items.find((i) => i.id === "acme/portal#91")!.actions[0], "start", "hand-started, no session to focus");
});

test("queue: one, already queued, section (skips stale, queued, running); host recorded; poller poked", async () => {
  const { ctx, calls } = fresh();
  let d = await backend.load(ctx);
  const r = backend.queue(ctx, d, ["acme/billing-api#412"]);
  assert.deepEqual([r.ok, r.message, r.queued], [true, "queued billing-api#412", ["acme/billing-api#412"]]);
  assert.equal(readReview(ctx.P.reviews, "acme/billing-api#412")!.host, "hc");
  assert.equal(calls.schedule, 1);
  d = await backend.load(ctx);
  assert.equal(backend.queue(ctx, d, ["acme/billing-api#412"]).ok, false);
  const sec = backend.queueSection(ctx, d, "review");
  assert.ok(sec.ok);
  assert.ok(!sec.queued!.includes("acme/billing-api#412") && !sec.queued!.includes("acme/portal#88"));
  assert.equal(backend.queueSection(ctx, await backend.load(ctx), "review").ok, false);
});

test("enter: starts now when there is no session; an hc session answers with the attach command", async () => {
  const { ctx } = fresh();
  let d = await backend.load(ctx);
  const r = await backend.enter(ctx, d, "acme/billing-api#412");
  assert.ok(r.ok);
  assert.equal(readReview(ctx.P.reviews, "acme/billing-api#412")!.now, true);
  updateReview(ctx.P.reviews, "acme/billing-api#412", (x) => ({ ...x!, phase: "started", promptSent: true, session: { host: "hc", name: "pr-billing-api-412", cwd: "/w", address: "t4" } }));
  d = await backend.load(ctx);
  assert.equal(d.agents["acme/billing-api#412"], "idle");
  const f = await backend.enter(ctx, d, "acme/billing-api#412");
  assert.deepEqual(f.attach, ["hc", "attach", "t4"]);
  assert.equal((await backend.enter(ctx, d, "acme/nope#1")).ok, false);
});

test("enter: a finished review whose session was closed keeps its report", async () => {
  const { ctx } = fresh();
  const gone = { ...ctx, hostDeps: { ...ctx.hostDeps, run: async () => JSON.stringify({ state: "exited" }) } };
  const key = "acme/billing-api#412", at = SAMPLE_NOW;
  updateReview(ctx.P.reviews, key, () => ({ key, mode: "review", phase: "started", queuedAt: at, promptSent: true,
    session: { host: "hc", name: "pr", cwd: "/w", address: "t4" }, report: { status: "ready", at, artifact: "https://claude.ai/artifacts/example" } }));
  const r = await backend.enter(gone, await backend.load(gone), key);
  assert.deepEqual([r.ok, r.message], [false, "session closed: a report, s review again"]);
  assert.equal(readReview(ctx.P.reviews, key)!.report?.artifact, "https://claude.ai/artifacts/example");
});

test("state: a host that hangs doesn't hold up state; the session counts as unknown", async () => {
  const d0 = fresh();
  const ctx = { ...d0.ctx, hostDeps: { run: () => new Promise<string>(() => {}) } };
  updateReview(ctx.P.reviews, "acme/billing-api#412", () => ({ key: "acme/billing-api#412", mode: "review", phase: "started", queuedAt: SAMPLE_NOW, promptSent: true, session: { host: "hc", name: "pr", cwd: "/w" } }));
  const t = Date.now();
  const d = await backend.load(ctx, true, 100);
  assert.ok(Date.now() - t < 500);
  assert.equal(d.agents["acme/billing-api#412"], "unknown");
});

test("open, artifact, refresh, resolve", async () => {
  const { ctx, calls } = fresh();
  const d = await backend.load(ctx);
  assert.equal(backend.openPr(d, "acme/portal#88").url, "https://bitbucket.org/acme/portal/pull-requests/88");
  assert.equal(backend.artifact(d, "acme/portal#88").ok, false);
  assert.equal(backend.artifact(d, "acme/billing-api#405").url, "https://claude.ai/artifacts/example");
  assert.ok(backend.refresh(ctx).ok);
  assert.equal(calls.poll, 1);
  assert.equal(backend.resolve(ctx, "portal#88"), "acme/portal#88");
  assert.equal(backend.resolve(ctx, "other/portal#88"), "other/portal#88");
  assert.equal(backend.resolve(ctx, "nonsense"), undefined);
});

test("demo mode: no poller pokes, no sessions, cleanup only drops the record, refresh doesn't poll", async () => {
  const { ctx: base, calls } = fresh();
  const ctx = backend.context({ ...base, demo: true, schedule: () => calls.schedule++, poll: () => (calls.poll++, { started: false }) });
  const d = await backend.load(ctx);
  const q = backend.queue(ctx, d, ["acme/billing-api#412"]);
  assert.match(q.message, /demo: nothing starts/);
  assert.equal((await backend.enter(ctx, d, "acme/billing-api#412")).message, "demo: no review sessions are started");
  assert.match(backend.refresh(ctx).message, /demo/);
  const c = await backend.cleanup(ctx, await backend.load(ctx), "acme/portal#90");
  assert.equal(c.message, "demo: removed the record, no git");
  assert.equal(readReview(ctx.P.reviews, "acme/portal#90"), undefined);
  assert.deepEqual(calls, { schedule: 0, poll: 0 }, "the demo never pokes or starts a poller");
});
