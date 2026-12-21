// docker.ts against a fake Engine API, and the CLI (json.ts) end to end on a fake machine.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { compose, listContainers, projectsOf, refreshCache } from "../docker.ts";
import { runJson } from "../json.ts";
import { appendUsage, readJobs, statePaths } from "../format.ts";
import { formatDuration, loadState } from "../app.ts";
import { c, pane, rec, world, type World } from "./world.ts";

const HERE = import.meta.dirname;
const items = (s: any) => s.sections.flatMap((x: any) => x.items);
const section = (s: any, id: string) => s.sections.find((x: any) => x.id === id).items.map((i: any) => i.id);
const out = (r: { out: object }) => r.out as any;
async function waitFor(cond: () => boolean | Promise<boolean>, ms = 10_000) {
  const end = Date.now() + ms;
  while (!(await cond())) { if (Date.now() > end) return false; await new Promise((r) => setTimeout(r, 50)); }
  return true;
}
/** Runs the real CLI with plain node, as another program would: no terminal, stdin closed. */
function cli(w: World, ...a: string[]) {
  return new Promise<{ code: number; out: string; err: string; ms: number }>((res) => {
    const t = Date.now();
    const p = spawn("node", [join(HERE, "..", "stacks.ts"), ...a], { env: w.env, stdio: ["ignore", "pipe", "pipe"] });
    let o = "", e = "";
    p.stdout.on("data", (d) => (o += d));
    p.stderr.on("data", (d) => (e += d));
    p.on("close", (code) => res({ code: code ?? -1, out: o, err: e, ms: Date.now() - t }));
  });
}

test("listContainers and projectsOf: grouping, earliest start, memory from cgroup or stats", async (t) => {
  const w = await world([
    c("alpha", 1, { id: "cg-alpha-1", started: "2026-12-20T10:05:00.123456789Z", memory: 100 << 20 }),
    c("alpha", 2, { started: "2026-12-20T10:00:00Z", memory: 200 << 20 }),
    c("alpha", 3, { state: "exited", started: undefined }),
    c("beta", 1, { state: "exited" }),
  ]);
  t.after(() => w.close());
  const ps = projectsOf(await listContainers(w.env));
  assert.deepEqual(ps.map((p) => [p.name, p.running, p.total]), [["alpha", 2, 3], ["beta", 0, 1]]);
  assert.equal(ps[0].started_at, "2026-12-20T10:00:00Z");
  assert.equal(ps[0].memory, 300 << 20, "cgroup minus inactive_file, stats minus inactive_file");
  assert.equal(ps[0].working_dir, "/code/alpha");
  assert.deepEqual(ps[0].config_files, ["/code/alpha/compose.yaml"]);
  assert.equal(ps[1].memory, 0);
});

test("docker unreachable: a clear error, kept next to the last good list in the cache", async (t) => {
  await assert.rejects(listContainers({ STACKS_DOCKER_SOCKET: "/nonexistent/docker.sock" }), /docker isn't reachable/);
  const w = await world([c("a", 1)]);
  t.after(() => w.close());
  await refreshCache(w.env);
  const cache = await refreshCache({ ...w.env, STACKS_DOCKER_SOCKET: "/nonexistent/docker.sock" });
  assert.deepEqual([cache.projects.map((p) => p.name), cache.error], [["a"], "docker isn't reachable at /nonexistent/docker.sock"]);
});

test("compose: project name only, never -v; first error line on failure", async (t) => {
  const w = await world();
  t.after(() => w.close());
  assert.deepEqual(await compose("alpha", "down", w.env), { ok: true });
  assert.deepEqual(await compose("boom-1", "stop", w.env), { ok: false, error: "cannot stop container: boom" });
  assert.deepEqual(w.log("docker"), ["compose -p alpha down", "compose -p boom-1 stop"]);
});

test("state: sections, users, actions, the header number and the docker age", async (t) => {
  const w = await world([c("orph", 1, { memory: 3 * 2 ** 30 }), c("used", 1), c("used", 2), c("loose", 1), c("old", 1, { state: "exited" })]);
  t.after(() => w.close());
  appendUsage(statePaths(w.env).usage, [rec("orph", "w1:p1"), rec("used", "w1:p2"), rec("used", "w1:p3", { event: "touched" })] as never);
  w.panes([pane("w1:p2", { agent_status: "working" })]);
  await refreshCache(w.env);
  const { out: s, code } = await runJson(["state"], w.env) as { out: any; code: number };
  assert.equal(code, 0);
  assert.equal(s.v, 1);
  assert.equal(s.summary, "3 running  4.5G");
  assert.deepEqual(s.sections.map((x: any) => [x.id, x.count]), [["orphans", 1], ["in-use", 1], ["kept", 0], ["unattributed", 1], ["stopped", 1]]);
  assert.deepEqual(s.sections.map((x: any) => x.folded), [false, false, true, true, true], "kept, unattributed, stopped start folded");
  const used = items(s).find((i: any) => i.id === "used");
  assert.deepEqual(used.users.map((u: any) => [u.id, u.status, u.agent_status ?? null]), [["w1:p2", "live", "working"], ["w1:p3", "gone", null]]);
  assert.equal(used.focus, "w1:p2");
  assert.deepEqual(used.actions, ["focus", "stop", "down"]);
  assert.equal(used.detail, "1.0G  2h");
  const orph = items(s).find((i: any) => i.id === "orph");
  assert.deepEqual([orph.status, orph.actions], ["orphan", ["stop", "down", "keep"]]);
  assert.deepEqual(items(s).find((i: any) => i.id === "old").actions, [], "stopped stacks are never acted on");
  assert.equal(s.herdr, "ok");
  assert.equal(s.docker.stale, false);
  assert.ok(s.docker.age_s <= 2);
  assert.deepEqual(w.log("herdr"), ["pane list"], "only liveness, no other herdr call");
});

test("state: herdr unreachable means unknown users, so no orphans", async (t) => {
  const w = await world([c("orph", 1)]);
  t.after(() => w.close());
  appendUsage(statePaths(w.env).usage, [rec("orph", "w1:p1")] as never);
  w.herdrDown();
  await refreshCache(w.env);
  const s = out(await runJson(["state"], w.env));
  assert.deepEqual(section(s, "orphans"), []);
  assert.deepEqual(section(s, "in-use"), ["orph"]);
  assert.equal(items(s)[0].users[0].status, "unknown");
  assert.equal(s.herdr, "unknown");
  assert.match(s.errors[0], /herdr didn't answer/);
});

/** The faster of two runs: the VPS runs at a load of 8-12 on 12 cores, and one sample can catch a spike. */
async function timedState(w: World) {
  const a = await cli(w, "state", "--json");
  if (a.ms < 1000) return a;
  const b = await cli(w, "state", "--json");
  return b.ms < a.ms ? b : a;
}

test("state answers within 1s with a slow docker: old figures with their age, refreshed in the background", async (t) => {
  const w = await world([c("a", 1)]);
  t.after(() => w.close());
  w.delay = 2500; // every docker API reply takes 2.5s
  // no cache yet: answers anyway, says it is reading docker
  let r = await timedState(w);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.err, "");
  assert.ok(r.ms < 1000, `first state took ${r.ms}ms`);
  let s = JSON.parse(r.out);
  assert.deepEqual([s.docker.refreshed_at, s.docker.refreshing, s.errors[0]], [null, true, "reading docker, try again in a moment"]);
  // the background refresh lands, and later calls use it
  assert.ok(await waitFor(() => existsSync(statePaths(w.env).docker), 20_000), "the background refresh wrote the cache");
  r = await timedState(w);
  assert.ok(r.ms < 1000, `cached state took ${r.ms}ms`);
  s = JSON.parse(r.out);
  assert.deepEqual(section(s, "unattributed"), ["a"]);
  // an old cache: returned as is with its age, and one refresh starts
  await new Promise((res) => setTimeout(res, 5200));
  w.containers.push(c("b", 1));
  r = await timedState(w);
  assert.ok(r.ms < 1000, `stale state took ${r.ms}ms`);
  s = JSON.parse(r.out);
  assert.deepEqual([section(s, "unattributed"), s.docker.stale, s.docker.refreshing], [["a"], false, true], "a few seconds old and refreshing: not stale");
  assert.ok(s.docker.age_s >= 5);
  // polling like any caller does: a refresh that started before "b" existed is followed by another one
  assert.ok(await waitFor(async () => section(await loadState(w.env), "unattributed").length === 2, 30_000));
});

test("stop and down return at once and run in the background; failures show on the row", async (t) => {
  const w = await world([c("orph", 1), c("boom", 1), c("old", 1, { state: "exited" })]);
  t.after(() => w.close());
  appendUsage(statePaths(w.env).usage, [rec("orph", "w1:p1"), rec("boom", "w1:p1")] as never);
  await refreshCache(w.env);

  w.containers[0].state = "exited"; // what the fake docker will report after the stop (the cache still says running)
  let r = await runJson(["stop", "orph"], w.env);
  assert.equal(r.code, 0);
  assert.deepEqual(Object.keys(r.out), ["v", "ok", "message", "state"]);
  assert.equal(out(r).message, "stopping orph");
  const row = items(out(r).state).find((i: any) => i.id === "orph");
  assert.deepEqual([row.job.action, row.job.status, row.actions], ["stop", "running", []]);
  // the job ran docker, refreshed the cache (now exited), and is gone
  assert.ok(await waitFor(() => !readJobs(statePaths(w.env).jobs).orph));
  assert.deepEqual(w.log("docker"), ["compose -p orph stop"]);
  assert.equal(items(out(await runJson(["state"], w.env))).find((i: any) => i.id === "orph").section, "stopped");

  r = await runJson(["stop", "boom"], w.env);
  assert.equal(r.code, 0, "started; the failure shows later");
  assert.ok(await waitFor(() => !!readJobs(statePaths(w.env).jobs).boom?.finished));
  const failed = items(out(await runJson(["state"], w.env))).find((i: any) => i.id === "boom");
  assert.deepEqual([failed.job.status, failed.job.error], ["failed", "cannot stop container: boom"]);
  assert.ok(failed.actions.includes("stop"), "can try again");

  r = await runJson(["stop", "old"], w.env);
  assert.deepEqual([r.code, out(r).message], [1, "old: stopped: left as it is"]);
  r = await runJson(["down", "old"], w.env);
  assert.deepEqual([r.code, out(r).message], [1, "old: stopped: left as it is"]);
  r = await runJson(["down", "nope"], w.env);
  assert.deepEqual([r.code, out(r).message], [1, "nope: that stack is gone"]);
  assert.equal((await runJson(["down"], w.env)).code, 2);
  assert.equal((await runJson(["frobnicate"], w.env)).code, 2);
});

test("keep: immediate, moves the orphan to kept for this start", async (t) => {
  const w = await world([c("orph", 1), c("other", 1)]);
  t.after(() => w.close());
  appendUsage(statePaths(w.env).usage, [rec("orph", "w1:p1"), rec("other", "w1:p1")] as never);
  await refreshCache(w.env);
  let r = await runJson(["keep", "orph"], w.env);
  assert.deepEqual([r.code, out(r).message], [0, "kept orph"]);
  assert.deepEqual([section(out(r).state, "kept"), section(out(r).state, "orphans")], [["orph"], ["other"]]);
  r = await runJson(["keep", "orph"], w.env);
  assert.deepEqual([r.code, out(r).message], [1, "orph: not an orphan"]);
});

test("stop-orphans, keep-orphans and orphans --new", async (t) => {
  const w = await world([c("a", 1), c("b", 1), c("used", 1)]);
  t.after(() => w.close());
  appendUsage(statePaths(w.env).usage, [rec("a", "w1:p1"), rec("b", "w1:p1"), rec("used", "w1:p2")] as never);
  w.panes([pane("w1:p2")]);
  await refreshCache(w.env);
  let r = await runJson(["orphans", "--new"], w.env);
  assert.deepEqual([out(r).orphans, out(r).message], [["a", "b"], "2 new: a, b"]);
  assert.deepEqual(out(await runJson(["orphans", "--new"], w.env)).orphans, [], "told once");
  assert.deepEqual(out(await runJson(["orphans"], w.env)).orphans, ["a", "b"], "without --new: all of them, marks nothing");
  r = await runJson(["keep-orphans"], w.env);
  assert.deepEqual(section(out(r).state, "kept"), ["a", "b"]);
  r = await runJson(["keep-orphans"], w.env);
  assert.deepEqual([r.code, out(r).message], [1, "no orphans"]);
  // a restart is a new start: an orphan again, and stop-orphans takes it
  w.containers[0].started = "2026-12-20T11:30:00Z";
  appendUsage(statePaths(w.env).usage, [rec("a", "w1:p1", { ts: "2026-12-20T11:31:00Z" })] as never);
  await refreshCache(w.env);
  r = await runJson(["stop-orphans"], w.env);
  assert.deepEqual([r.code, out(r).message], [0, "stopping a"]);
  assert.ok(await waitFor(() => w.log("docker").length === 1));
  assert.deepEqual(w.log("docker"), ["compose -p a stop"]);
});

test("the real CLI: JSON only on stdout, nothing on stderr when ok, exit codes 0/1/2", async (t) => {
  const w = await world([c("a", 1)]);
  t.after(() => w.close());
  await refreshCache(w.env);
  let r = await cli(w, "state", "--json");
  assert.deepEqual([r.code, r.err], [0, ""]);
  assert.equal(JSON.parse(r.out).sections[3].items[0].id, "a");
  r = await cli(w, "keep", "a", "--json");
  assert.equal(r.code, 1);
  assert.equal(JSON.parse(r.out).message, "a: not an orphan");
  r = await cli(w, "stop");
  assert.equal(r.code, 2);
  assert.match(r.err, /usage: stacks stop/);
  r = await cli(w, "stop", "a");
  assert.deepEqual([r.code, r.out], [0, "stopping a\n"]);
});

test("formatDuration", () => {
  assert.deepEqual([5, 60, 90, 125, 1500].map(formatDuration), ["5min", "1h", "1h30", "2h05", "1d"]);
});

test("the contract files are byte-identical in both plugins", () => {
  const other = join(HERE, "..", "..", "..", "plugins", "herdr-tidy", "lib");
  for (const f of ["format.ts", "docker.ts", "host.ts"]) {
    if (!existsSync(join(other, f))) assert.fail(`missing plugins/herdr-tidy/lib/${f}`);
    assert.equal(readFileSync(join(HERE, "..", f), "utf8"), readFileSync(join(other, f), "utf8"), f);
  }
});
