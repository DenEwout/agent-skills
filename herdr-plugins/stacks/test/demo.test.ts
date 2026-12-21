// The demo outside herdr: `sizes` prints every size within its width and `clean` leaves nothing behind. Every
// HERDR_* variable is removed so nothing can reach a herdr server; the demo's docker is its own fake.
import { test } from "node:test";
import { tmp } from "./world.ts";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { strWidth } from "../text.ts";

const HERE = join(import.meta.dirname, "..");
const bare = (dir: string) => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("HERDR_") && !k.startsWith("STACKS_"))),
  STACKS_DEMO_DIR: dir, DOCKER_HOST: "unix:///nonexistent-real-docker.sock",
});
const daemons = (dir: string) => spawnSync("pgrep", ["-f", `fake.ts serve ${dir}`], { encoding: "utf8" }).stdout.trim();

test("demo sizes: six frames, none wider than its terminal, on the pretend machine; clean removes it all", () => {
  const dir = join(tmp("stacks-demo-"), "d");
  const out = execFileSync("sh", [join(HERE, "demo.sh"), "sizes"], { env: bare(dir), encoding: "utf8", timeout: 60_000 });
  const frames = out.split(/\n── (\d+) columns x (\d+) rows ──\n/).slice(1);
  assert.equal(frames.length / 3, 6, out);
  for (let k = 0; k < frames.length; k += 3) {
    const [w, h, body] = [+frames[k], +frames[k + 1], frames[k + 2].replace(/\n$/, "")];
    const lines = body.split("\n");
    assert.equal(lines.length, h, `${w}x${h}`);
    assert.match(lines[0], /^ stacks/);
    for (const l of lines) assert.ok(strWidth(l) <= w, `${w}x${h}: "${l}"`);
  }
  assert.match(out, /demo-e2e/, "the demo stacks, not this machine's");
  assert.equal(daemons(dir), "", "sizes stops the fake docker it started");
  execFileSync("sh", [join(HERE, "demo.sh"), "clean"], { env: bare(dir), encoding: "utf8" });
  assert.ok(!existsSync(dir));
});

test("the demo's docker only knows compose stop and down of its own stacks", () => {
  const dir = tmp("stacks-demo-");
  execFileSync("node", ["--no-warnings", join(HERE, "demo", "setup.ts"), dir]);
  const docker = join(dir, "bin", "docker");
  assert.equal(spawnSync(docker, ["ps"]).status, 1);
  assert.equal(spawnSync(docker, ["compose", "-p", "billing-perf", "stop"], { encoding: "utf8" }).status, 1, "not one of the demo's stacks");
});
