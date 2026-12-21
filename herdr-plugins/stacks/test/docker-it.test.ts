// Against the real docker, opt-in: STACKS_DOCKER_IT=1 node --test herdr-plugins/stacks/test/docker-it.test.ts
// Creates its own throwaway compose project (one alpine sleep container) with a unique name and only ever acts
// on that project by name. Every other stack on the machine is only read. herdr is a fake with no panes, and
// the state dir is a temp dir, so nothing of the real usage log, marks or herdr is touched.
import { test } from "node:test";
import { tmp } from "./world.ts";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appendUsage, readJobs, statePaths } from "../format.ts";

const HERE = import.meta.dirname;
const skip = process.env.STACKS_DOCKER_IT !== "1" && "set STACKS_DOCKER_IT=1 to run against the real docker";

test("real docker: a throwaway stack becomes an orphan, stops in the background, goes down", { skip, timeout: 180_000 }, async (t) => {
  const d = tmp("stacks-it-");
  const name = `htidy-it-${process.pid}`;
  writeFileSync(join(d, "compose.yaml"), `services:\n  sleeper:\n    image: alpine:latest\n    command: ["sleep", "3600"]\n`);
  const herdr = join(d, "herdr");
  writeFileSync(herdr, `#!/bin/sh\necho '{"id":"x","result":{"panes":[]}}'\n`);
  chmodSync(herdr, 0o755);
  const env = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", HERDR_STACKS_STATE_DIR: join(d, "state"), STACKS_HERDR_BIN: herdr };
  const mine = (...a: string[]) => execFileSync("docker", ["compose", "-p", name, ...a], { cwd: d, stdio: "pipe" });
  t.after(() => { try { mine("down"); } catch { /* already gone */ } });
  mine("up", "-d");

  const cli = (...a: string[]) => {
    const t0 = Date.now();
    const r = spawnSync("node", [join(HERE, "..", "stacks.ts"), ...a, "--json"], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return { ...r, json: JSON.parse(r.stdout), ms: Date.now() - t0 };
  };
  const item = (s: any) => s.sections.flatMap((x: any) => x.items).find((i: any) => i.id === name);
  const until = async (f: () => boolean, ms = 60_000) => {
    const end = Date.now() + ms;
    while (!f()) { if (Date.now() > end) return false; await new Promise((r) => setTimeout(r, 500)); }
    return true;
  };

  // the first call starts the cache; poll until docker's answer is in
  assert.ok(await until(() => item(cli("state").json)?.section === "unattributed"));
  const r = cli("state");
  assert.ok(r.ms < 1000, `state took ${r.ms}ms`);
  assert.equal(r.stderr, "");

  // a user that is gone: the stack is an orphan
  appendUsage(statePaths(env).usage, [{
    ts: new Date().toISOString(), event: "started", project: name, working_dir: d, session_id: "it", pane: { id: "w0:p0", label: "it" }, cwd: d,
  }]);
  assert.equal(item(cli("state").json).section, "orphans");
  assert.deepEqual(cli("orphans", "--new").json.orphans.includes(name), true);

  const stop = cli("stop", name);
  assert.equal(stop.status, 0);
  assert.ok(stop.ms < 1500, `stop returned after ${stop.ms}ms`);
  assert.equal(item(stop.json.state).job.status, "running");
  assert.ok(await until(() => !readJobs(statePaths(env).jobs)[name]));
  assert.ok(await until(() => item(cli("state").json)?.section === "stopped"));

  // stopped stacks are left alone
  assert.equal(cli("down", name).status, 1);
  mine("start");
  assert.ok(await until(() => item(cli("state").json)?.state === "running"));
  assert.equal(cli("down", name).status, 0);
  assert.ok(await until(() => !readJobs(statePaths(env).jobs)[name]));
  assert.ok(await until(() => !item(cli("state").json)));
});
