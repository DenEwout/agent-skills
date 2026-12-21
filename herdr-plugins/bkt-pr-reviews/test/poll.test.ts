import assert from "node:assert/strict";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Bitbucket, BudgetExhausted, RateLimited, splitNext } from "../bitbucket.ts";
import { defaults } from "../config.ts";
import { emptyCache, freshNeeds, poll, readCache, writeCache } from "../poll.ts";
import { ANN, BOB, ME, approval, comment, fakeBkt, prValue, update } from "./fixtures.ts";

const NOW = Date.parse("2026-12-20T12:00:00Z");
const cfg = { ...defaults(), workspace: "acme" };
const client = (run: any, budget = 400, count = 0) =>
  new Bitbucket({ run, budget, calls: { hour: "2026-12-20T12", count }, now: () => NOW, sleep: async () => {} });

// ── client ──────────────────────────────────────────────────────────────────────────────────────
test("client: every call is a forced GET, counted per hour", async () => {
  const f = fakeBkt({ "/user": ME });
  const bb = client(f.run);
  await bb.get("/user");
  assert.equal(f.calls[0].method, "GET");
  assert.equal(bb.calls.count, 1);
  const next = new Bitbucket({ run: f.run, budget: 5, calls: { hour: "2026-12-20T11", count: 5 }, now: () => NOW });
  assert.equal(next.remaining(), 5, "a new clock hour resets the count");
});

test("client: retries network errors, not 4xx; 429 stops; budget stops", async () => {
  let n = 0;
  const flaky = client(async () => { if (++n < 3) throw new Error("connection reset by peer"); return "{}"; });
  assert.deepEqual(await flaky.get("/x"), {});
  assert.equal(n, 3);
  let m = 0;
  await assert.rejects(client(async () => { m++; throw new Error("404 Not Found"); }).get("/x"), /404/);
  assert.equal(m, 1);
  await assert.rejects(client(async () => { throw new Error("HTTP 429 Too Many Requests"); }).get("/x"), RateLimited);
  await assert.rejects(client(async () => "{}", 3, 3).get("/x"), BudgetExhausted);
});

test("client: getAll follows next links and stops early on request", async () => {
  const f = fakeBkt({
    "/r": (p: any) => p.page === "2" ? { values: [3] } : { values: [1, 2], next: "https://api.bitbucket.org/2.0/r?pagelen=2&page=2" },
  });
  assert.deepEqual(await client(f.run).getAll("/r", { pagelen: 2 }), [1, 2, 3]);
  const g = fakeBkt({ "/r": { values: [1], next: "https://api.bitbucket.org/2.0/r?page=2" } });
  assert.deepEqual(await client(g.run).getAll("/r", {}, { stop: () => true }), [1]);
  assert.equal(g.calls.length, 1);
  assert.deepEqual(splitNext("https://api.bitbucket.org/2.0/repositories/acme?sort=-updated_on&page=3"),
    { path: "/repositories/acme", params: { sort: "-updated_on", page: "3" } });
});

// ── poll ────────────────────────────────────────────────────────────────────────────────────────
function world() {
  const prs = {
    api: [prValue({ id: 1, repo: "api", reviewers: [ME], updated_on: "2026-12-19T10:00:00+00:00", head: "aaaaaaaaaaaa" }),
      prValue({ id: 2, repo: "api", reviewers: [BOB], updated_on: "2026-12-19T11:00:00+00:00", head: "cccccccccccc" })],
    web: [prValue({ id: 7, repo: "web", reviewers: [ME], updated_on: "2026-12-18T10:00:00+00:00", head: "dddddddddddd" })],
  };
  const own = [prValue({ id: 9, repo: "web", author: ME, reviewers: [BOB], updated_on: "2026-12-19T09:00:00+00:00", head: "eeeeeeeeeeee" })];
  const activity: Record<string, any[]> = {
    "api/1": [update("2026-12-19T08:00:00+00:00", "aaaaaaaaaaaa")],
    "api/2": [update("2026-12-19T08:00:00+00:00", "cccccccccccc"), comment("2026-12-19T11:00:00+00:00", BOB, "@{557058:me} ?")],
    "web/7": [update("2026-12-17T08:00:00+00:00", "dddddddddddd"), approval("2026-12-18T09:00:00+00:00", ME)],
    "web/9": [update("2026-12-17T08:00:00+00:00", "eeeeeeeeeeee", ME), comment("2026-12-19T09:00:00+00:00", BOB, "nit")],
  };
  const repos = [
    { slug: "api", updated_on: "2026-12-19T11:00:00+00:00" },
    { slug: "web", updated_on: "2026-12-18T10:00:00+00:00" },
    { slug: "old", updated_on: "2026-10-01T10:00:00+00:00" },
  ];
  const routes: Record<string, any> = {
    "/user": ME,
    "/repositories/acme": { values: repos },
    "/repositories/acme/([\\w-]+)/pullrequests": (_p: any, path: string) => ({ values: (prs as any)[path.split("/")[3]] ?? [] }),
    "/workspaces/acme/pullrequests/.*": { values: own },
    "/repositories/acme/([\\w-]+)/pullrequests/(\\d+)/activity": (_p: any, path: string) => {
      const [, , , repo, , id] = path.split("/");
      return { values: [...(activity[`${repo}/${id}`] ?? [])].reverse() };
    },
    "/repositories/acme/([\\w-]+)/pullrequests/(\\d+)": { state: "MERGED" },
  };
  return { prs, own, activity, repos, routes };
}

test("poll: first sweep finds review requests, mentions and feedback on my PRs", async () => {
  const w = world();
  const f = fakeBkt(w.routes);
  const r = await poll(emptyCache("acme"), { bb: client(f.run), cfg, now: NOW, sweep: true });
  assert.equal(r.cache.lastError, undefined);
  const need = Object.fromEntries(Object.values(r.cache.prs).filter((p) => p.need).map((p) => [p.key, p.need!.section]));
  assert.deepEqual(need, { "acme/api#1": "review", "acme/api#2": "mention", "acme/web#9": "mine" });
  assert.equal(r.fresh.length, 3);
  assert.ok(f.calls.every((c) => c.method === "GET"));
  assert.ok(!f.calls.some((c) => c.path.includes("/old/")), "repos outside the window are not listed");
  assert.equal(r.cache.repoMark, "2026-12-19T11:00:00+00:00");
  assert.equal(r.cache.calls.count, f.calls.length);
});

test("poll: incremental run re-queries only changed repos and reuses cached activity", async () => {
  const w = world();
  const first = await poll(emptyCache("acme"), { bb: client(fakeBkt(w.routes).run), cfg, now: NOW, sweep: true });
  // nothing changed: no repo calls, no activity calls
  const f = fakeBkt(w.routes);
  const second = await poll(first.cache, { bb: client(f.run), cfg, now: NOW + 600_000, sweep: false });
  assert.deepEqual(f.calls.map((c) => c.path), ["/repositories/acme", "/workspaces/acme/pullrequests/%7Bme-uuid%7D"]);
  assert.equal(second.fresh.length, 0);
  // Ann pushes to api#1 after I approved: the repo moves, the PR moves, it's a re-review
  w.repos[0].updated_on = "2026-12-20T11:30:00+00:00";
  w.prs.api[0] = prValue({ id: 1, repo: "api", reviewers: [ME], updated_on: "2026-12-20T11:30:00+00:00", head: "ffffffffffff" });
  w.activity["api/1"] = [update("2026-12-19T08:00:00+00:00", "aaaaaaaaaaaa"), approval("2026-12-19T09:00:00+00:00", ME),
    update("2026-12-20T11:30:00+00:00", "ffffffffffff")];
  const g = fakeBkt(w.routes);
  const third = await poll(second.cache, { bb: client(g.run), cfg, now: NOW + 1_200_000, sweep: false });
  assert.deepEqual(third.cache.prs["acme/api#1"].need, { section: "review", reason: "new commits", since: "2026-12-20T11:30:00+00:00", rereview: true, by: "Ann Author" });
  assert.deepEqual(third.fresh.map((p) => p.key), ["acme/api#1"]);
  assert.ok(g.calls.some((c) => c.path === "/repositories/acme/api/pullrequests/1/activity"));
  assert.ok(!g.calls.some((c) => c.path.includes("/web/pullrequests/7")), "unchanged PRs keep their cached activity");
});

test("poll: a failure keeps the previous list and doesn't advance the mark", async () => {
  const w = world();
  const first = await poll(emptyCache("acme"), { bb: client(fakeBkt(w.routes).run), cfg, now: NOW, sweep: true });
  w.repos[0].updated_on = "2026-12-20T11:30:00+00:00";
  const f = fakeBkt(w.routes, { fail: (p) => (p === "/repositories/acme/api/pullrequests" ? "404 repository gone" : undefined) });
  const r = await poll(first.cache, { bb: client(f.run), cfg, now: NOW + 600_000, sweep: false });
  assert.match(r.cache.lastError!.message, /404/);
  assert.equal(r.cache.repoMark, first.cache.repoMark);
  assert.equal(r.cache.lastPoll, first.cache.lastPoll);
  assert.deepEqual(Object.keys(r.cache.prs).sort(), Object.keys(first.cache.prs).sort());
});

test("poll: activity waits when the call budget runs low, mine and review requests first", async () => {
  const w = world();
  const f = fakeBkt(w.routes);
  // budget: /user, repos, 2 repo lists, own = 5 calls; reserve 10; allow 2 activity calls
  const r = await poll(emptyCache("acme"), { bb: client(f.run, 17), cfg, now: NOW, sweep: true });
  assert.equal(r.cache.deferred, 2);
  const fetched = f.calls.filter((c) => c.path.endsWith("/activity")).map((c) => c.path);
  assert.equal(fetched.length, 2);
  assert.ok(!fetched.some((p) => p.includes("/api/pullrequests/2/")), "the mention-only candidate waits");
});

test("poll: a closed PR with a session is reported for cleanup", async () => {
  const w = world();
  const first = await poll(emptyCache("acme"), { bb: client(fakeBkt(w.routes).run), cfg, now: NOW, sweep: true });
  w.repos[1].updated_on = "2026-12-20T11:40:00+00:00";
  w.prs.web = [];
  w.own.length = 0;
  const r = await poll(first.cache, { bb: client(fakeBkt(w.routes).run), cfg, now: NOW + 600_000, sweep: false, tracked: new Set(["acme/web#9"]) });
  assert.deepEqual(r.closed, ["acme/web#9"]);
  assert.equal(r.cache.closed["acme/web#9"].state, "MERGED");
  assert.equal(r.cache.prs["acme/web#9"], undefined);
  assert.equal(r.cache.prs["acme/web#7"], undefined);
});

test("cache: atomic write and read back; other workspace or junk starts empty", () => {
  const dir = mkdtempSync(join(tmpdir(), "bkt-cache-"));
  const path = join(dir, "cache.json");
  const c = { ...emptyCache("acme"), lastPoll: "2026-12-20T12:00:00.000Z" };
  writeCache(path, c);
  assert.deepEqual(readCache(path, "acme"), c);
  assert.deepEqual(readdirSync(dir), ["cache.json"]);
  assert.deepEqual(readCache(path, "other").prs, {});
  assert.deepEqual(readCache(join(dir, "missing.json"), "acme"), emptyCache("acme"));
});

test("freshNeeds: new, changed section and changed since count; unchanged doesn't", () => {
  const p = (since: string, section = "review") => ({ key: "k", need: { section, reason: "", since } }) as any;
  const a = { ...emptyCache("acme"), prs: { k: p("t1") } };
  assert.equal(freshNeeds(a, { ...a, prs: { k: p("t1") } }).length, 0);
  assert.equal(freshNeeds(a, { ...a, prs: { k: p("t2") } }).length, 1);
  assert.equal(freshNeeds(a, { ...a, prs: { k: p("t1", "mention") } }).length, 1);
  assert.equal(freshNeeds(emptyCache("acme"), a).length, 1);
  void ANN;
});
