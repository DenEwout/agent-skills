// Builds the demo world in DIR: six compose stacks on the pretend docker (demo/fake.ts), a usage log that
// says who started them, and the panes the pretend herdr lists. Nothing outside DIR is read or written.
//   node demo/setup.ts DIR [LIVE_PANE]
// LIVE_PANE is the pane that counts as the live user of the "in use" stack: inside herdr your own pane, so
// enter on that row takes you back to it.
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DemoContainer } from "./fake.ts";

const [dir, live = "w1:p1"] = process.argv.slice(2);
if (!dir) { console.error("usage: setup.ts DIR [LIVE_PANE]"); process.exit(2); }
const fake = join(import.meta.dirname, "fake.ts");
const state = join(dir, "state");
for (const d of [state, join(dir, "plugin-state")]) rmSync(d, { recursive: true, force: true });
for (const d of [state, join(dir, "bin"), join(dir, "cgroup"), join(dir, "plugin-state"), join(dir, "plugin-config")]) mkdirSync(d, { recursive: true });

const now = Date.now();
const ago = (min: number) => new Date(now - min * 60_000).toISOString();
const G = 2 ** 30, M = 2 ** 20;
// name, minutes since start, memory per container, services, running
const stacks: [string, number, number, string[], boolean][] = [
  ["demo-e2e", 125, 1.1 * G, ["app", "db", "selenium"], true],
  ["demo-search", 25, 900 * M, ["opensearch"], true],
  ["demo-api", 40, 560 * M, ["api", "db"], true],
  ["demo-perf", 7 * 60, 2.4 * G, ["gatling"], true],
  ["demo-cache", 26 * 60, 380 * M, ["redis"], true],
  ["demo-old", 3 * 24 * 60, 0, ["app", "db"], false],
];
const containers: DemoContainer[] = stacks.flatMap(([project, min, memory, services, running]) => services.map((service, k) => ({
  id: `${project}-${service}-${k}`.replace(/[^a-z0-9]/g, "").padEnd(16, "0"), project, service,
  state: running ? "running" : "exited", started: ago(min - k), memory, working_dir: `/srv/demo/${project}`,
})));
writeFileSync(join(dir, "containers.json"), JSON.stringify(containers, null, 2));

// who started what: e2e, search and perf by panes that are gone, api by the live pane; cache by nobody known
const rec = (project: string, min: number, pane: string, label: string) => ({
  ts: ago(min), event: "started", project, working_dir: `/srv/demo/${project}`, session_id: `demo-${pane}`, pane: { id: pane, label }, cwd: `/srv/demo/${project}`,
});
const usage = [rec("demo-perf", 7 * 60 - 1, "w9:p7", "perf-run"), rec("demo-e2e", 124, "w9:p4", "e2e-runner"),
  rec("demo-api", 39, live, "api-work"), rec("demo-search", 24, "w9:p5", "search-spike")];
writeFileSync(join(state, "usage.jsonl"), usage.map((u) => JSON.stringify(u)).join("\n") + "\n");
// perf was kept on purpose for this start: it shows under kept, not as an orphan
const perfStart = containers.find((c) => c.project === "demo-perf")!.started;
writeFileSync(join(state, "marks.json"), JSON.stringify({ kept: { "demo-perf": perfStart }, notified: { "demo-perf": perfStart, "demo-e2e": ago(125), "demo-search": ago(25) } }));
writeFileSync(join(dir, "panes.json"), JSON.stringify({ id: "demo", result: { panes: [
  { pane_id: live, label: "api-work", agent: "claude", agent_status: "working", agent_session: { value: `demo-${live}` } },
] } }));

for (const role of ["docker", "herdr"]) {
  const p = join(dir, "bin", role);
  writeFileSync(p, `#!/bin/sh\nexec node --no-warnings '${fake}' ${role} '${dir}' "$@"\n`);
  chmodSync(p, 0o755);
}
console.log(`${containers.length} containers in ${stacks.length} stacks`);
