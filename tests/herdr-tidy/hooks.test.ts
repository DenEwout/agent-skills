// The herdr-tidy hooks against a fake docker and a fake herdr (herdr-plugins/stacks/test/world.ts). Nothing
// reaches the live herdr server or the real docker: STACKS_HERDR_BIN and STACKS_DOCKER_SOCKET point at fakes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { c, pane, rec, world, type World } from "../../herdr-plugins/stacks/test/world.ts";
import { appendUsage, readUsage, statePaths } from "../../plugins/herdr-tidy/lib/format.ts";
import { skipReason } from "../../plugins/herdr-tidy/hooks/guard.ts";
import { folderNames, isDefaultLabel, slugify, titleReady } from "../../plugins/herdr-tidy/hooks/naming.ts";
import * as Tidy from "../../plugins/herdr-tidy/hooks/tidy.ts";
import * as Rec from "../../plugins/herdr-tidy/hooks/stacks-record.ts";
import * as Orph from "../../plugins/herdr-tidy/hooks/orphan-check.ts";

const HOOKS = join(import.meta.dirname, "..", "..", "plugins", "herdr-tidy", "hooks");
const INTERACTIVE = { HERDR_ENV: "1", HERDR_PANE_ID: "w5:p2", HERDR_TAB_ID: "w5:t1", HERDR_WORKSPACE_ID: "w5", CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDE_CODE_SESSION_ATTENDED: "1" };
const envOf = (w: World, extra: Record<string, string> = {}) => ({ ...w.env, ...INTERACTIVE, HERDR_TIDY_STATE_DIR: join(w.dir, "tidy"), ...extra });
/** Collects what a hook would start detached, instead of starting it. */
const spy = () => { const calls: { file: string; input: any }[] = []; return { calls, fn: (file: string, input: object) => { calls.push({ file, input }); } }; };
async function waitFor(cond: () => boolean, ms = 10_000) {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) return false; await new Promise((r) => setTimeout(r, 50)); }
  return true;
}
/** Runs a hook as Claude Code does: JSON on stdin, the session's environment. */
function runHook(file: string, input: object, env: Record<string, string>) {
  return new Promise<{ code: number; err: string; ms: number }>((res) => {
    const t = Date.now();
    const p = spawn("node", [join(HOOKS, file)], { env: { ...env, HERDR_TIDY_DEBUG: "1" }, stdio: ["pipe", "ignore", "pipe"] });
    let e = "";
    p.stderr.on("data", (d) => (e += d));
    p.on("close", (code) => res({ code: code ?? -1, err: e, ms: Date.now() - t }));
    p.stdin.end(JSON.stringify(input));
  });
}

// ── gate and naming ─────────────────────────────────────────────────────────────────────────────
test("skipReason: only interactive top-level sessions inside the herdr TUI", () => {
  assert.equal(skipReason(INTERACTIVE), undefined);
  assert.equal(skipReason({ ...INTERACTIVE, HERDR_ENV: undefined }), "not in herdr");
  assert.equal(skipReason({ ...INTERACTIVE, HERDR_PANE_ID: undefined }), "not in herdr");
  assert.equal(skipReason({ HC_TERMINAL_ID: "t1", CLAUDE_CODE_ENTRYPOINT: "cli" }), "not in herdr", "hc isn't a target");
  assert.equal(skipReason({ ...INTERACTIVE, HERDR_TIDY_SKIP: "1" }), "HERDR_TIDY_SKIP");
  assert.equal(skipReason({ ...INTERACTIVE, CLAUDE_CODE_ENTRYPOINT: "sdk-cli", CLAUDE_CODE_SESSION_ATTENDED: "0" }), "headless");
  assert.equal(skipReason({ ...INTERACTIVE, CLAUDE_CODE_SESSION_ATTENDED: "0" }), "headless");
});

test("slugify: lowercase ASCII, hyphens, 4 words, 32 characters, Dutch stays Dutch", () => {
  assert.equal(slugify("Herdr-tidy compose stacks build"), "herdr-tidy-compose-stacks-build");
  assert.equal(slugify("Factuur controle für Ölé-café en meer woorden"), "factuur-controle-fur-ole-cafe");
  assert.equal(slugify("Fix the flaky e2e test in invoicingfrontend"), "fix-the-flaky-e2e");
  assert.equal(slugify("Investigate intermittent authentication regressions"), "investigate-intermittent");
  assert.equal(slugify("supercalifragilisticexpialidocious-and-more"), "supercalifragilisticexpialidocio");
  assert.equal(slugify("  ✳ !!  "), "");
});

test("titleReady and isDefaultLabel", () => {
  assert.ok(!titleReady("ewout@devbox0001: ~/IdeaProjects/acme/atlas"));
  assert.ok(!titleReady("") && !titleReady("Claude Code") && !titleReady("zsh"));
  assert.ok(titleReady("Herdr-tidy compose stacks build"));
  const cwd = "/home/ewout/code/side/agent-skills-tidy";
  assert.deepEqual(folderNames(cwd), ["agent-skills-tidy", "side", "code", "ewout", "home"]);
  for (const l of ["", "1", "12", "shell", "side", "agent-skills-tidy", undefined]) assert.ok(isDefaultLabel(l, cwd), String(l));
  for (const l of ["stacks-worker", "side: herdr-tidy", "acme"]) assert.ok(!isDefaultLabel(l, cwd), l);
});

// ── tidy ────────────────────────────────────────────────────────────────────────────────────────
function tidyWorld(w: World, o: { paneLabel?: string; title?: string; tabLabel?: string; paneCount?: number; wsLabel?: string } = {}) {
  const cwd = "/home/ewout/code/side/agent-skills-tidy";
  w.put("pane-w5:p2.json", { id: "x", result: { pane: pane("w5:p2", { label: o.paneLabel ?? "", cwd, tab_id: "w5:t1", workspace_id: "w5", terminal_title_stripped: o.title ?? "Herdr-tidy compose stacks build" }) } });
  w.put("tab-w5:t1.json", { id: "x", result: { tab: { tab_id: "w5:t1", label: o.tabLabel ?? "1", pane_count: o.paneCount ?? 1 } } });
  w.put("workspace-w5.json", { id: "x", result: { workspace: { workspace_id: "w5", label: o.wsLabel ?? "side" } } });
  return { pane: "w5:p2", tab: "w5:t1", workspace: "w5", cwd, prompt: "kun je de stacks bouwen aub" };
}

test("tidy hook: first prompt only, starts the run detached, skips outside herdr", async (t) => {
  const w = await world();
  t.after(() => w.close());
  const s = spy();
  const input = { hook_event_name: "UserPromptSubmit", session_id: "abc", cwd: "/code/x", prompt: "hello there" };
  assert.equal(Tidy.hook(input, envOf(w), s.fn), "started");
  assert.deepEqual(s.calls[0].input, { pane: "w5:p2", tab: "w5:t1", workspace: "w5", cwd: "/code/x", prompt: "hello there" });
  assert.equal(Tidy.hook(input, envOf(w), s.fn), "skip: not the first prompt");
  assert.equal(Tidy.hook({ ...input, session_id: "other" }, { ...envOf(w), HERDR_ENV: "" }, s.fn), "skip: not in herdr");
  assert.equal(s.calls.length, 1);
});

test("tidy run: names pane, tab and workspace when their labels are defaults", async (t) => {
  const w = await world();
  t.after(() => w.close());
  const done = await Tidy.run(tidyWorld(w), envOf(w), 0);
  assert.deepEqual(done, ["pane=herdr-tidy-compose-stacks-build", "tab=herdr-tidy-compose-stacks-build", "workspace=agent-skills-tidy: herdr-tidy-compose-stacks-build"]);
  assert.deepEqual(w.log("herdr").filter((l) => l.includes("rename")), [
    "pane rename w5:p2 herdr-tidy-compose-stacks-build", "tab rename w5:t1 herdr-tidy-compose-stacks-build",
    "workspace rename w5 agent-skills-tidy: herdr-tidy-compose-stacks-build",
  ]);
});

test("tidy run: deliberate labels and a workspace another session named stay as they are", async (t) => {
  const w = await world();
  t.after(() => w.close());
  const done = await Tidy.run(tidyWorld(w, { paneLabel: "stacks-worker", tabLabel: "build", wsLabel: "agent-skills: journal" }), envOf(w), 0);
  assert.deepEqual(done, []);
  assert.ok(!w.log("herdr").some((l) => l.includes("rename")));
});

test("tidy run: the tab only from its first agent pane; the prompt when no title comes", async (t) => {
  const w = await world();
  t.after(() => w.close());
  w.panes([pane("w5:p1", { tab_id: "w5:t1" }), pane("w5:p2", { tab_id: "w5:t1" })]);
  let done = await Tidy.run(tidyWorld(w, { paneCount: 2 }), envOf(w), 0);
  assert.ok(!done.some((d) => d.startsWith("tab=")), "w5:p1 is the tab's first agent pane");
  w.panes([pane("w5:p1", { tab_id: "w5:t1", agent: undefined }), pane("w5:p2", { tab_id: "w5:t1" })]);
  done = await Tidy.run(tidyWorld(w, { paneCount: 2, title: "ewout@vmi: ~/x" }), envOf(w), 30, 10);
  assert.deepEqual(done[0], "pane=kun-je-de-stacks");
  assert.ok(done.includes("tab=kun-je-de-stacks"), "w5:p1 hosts no agent");
});

test("tidy as a real hook: returns at once, the detached run renames", async (t) => {
  const w = await world();
  t.after(() => w.close());
  tidyWorld(w);
  const r = await runHook("tidy.ts", { hook_event_name: "UserPromptSubmit", session_id: "real-1", cwd: "/home/ewout/code/side/agent-skills-tidy", prompt: "x" }, envOf(w));
  assert.deepEqual([r.code, r.err], [0, "herdr-tidy: started\n"]);
  assert.ok(await waitFor(() => w.log("herdr").filter((l) => l.includes("rename")).length === 3));
});

// ── stacks-record ───────────────────────────────────────────────────────────────────────────────
test("stacks-record gate: keywords or a slow call", () => {
  assert.ok(Rec.gate("docker compose up -d", 100));
  assert.ok(Rec.gate("./scripts/run-e2e.sh", 100));
  assert.ok(Rec.gate("mvn verify", 6000));
  assert.ok(!Rec.gate("git status", 50));
  assert.ok(!Rec.gate("ls", undefined));
});

test("stacks-record hook: quick calls exit without starting anything", async (t) => {
  const w = await world();
  t.after(() => w.close());
  const s = spy();
  const base = { hook_event_name: "PostToolUse", tool_name: "Bash", session_id: "s1", cwd: "/code" };
  assert.equal(Rec.hook({ ...base, tool_input: { command: "git status" }, duration_ms: 40 }, envOf(w), s.fn), "skip: gate");
  assert.equal(Rec.hook({ ...base, tool_input: { command: "docker compose up -d" }, duration_ms: 900 }, envOf(w), s.fn), "started");
  assert.deepEqual(s.calls[0].input, { command: "docker compose up -d", cwd: "/code", session_id: "s1", pane: "w5:p2" });
  const r = await runHook("stacks-record.ts", { ...base, tool_input: { command: "ls -la" }, duration_ms: 12 }, envOf(w));
  assert.deepEqual([r.code, r.err], [0, "herdr-tidy: skip: gate\n"]);
  assert.ok(r.ms < 1000, `${r.ms}ms`);
});

test("stacks-record run: first snapshot, then started, touched, removed, with the pane's label", async (t) => {
  const w = await world([c("old", 1)]);
  t.after(() => w.close());
  w.put("pane-w5:p2.json", { id: "x", result: { pane: pane("w5:p2", { label: "e2e-runner" }) } });
  const env = envOf(w);
  const at = (s: string) => new Date(`2026-12-20T${s}Z`);
  assert.deepEqual(await Rec.run({ command: "docker ps", cwd: "/elsewhere", session_id: "s1", pane: "w5:p2" }, env, at("11:00:00")), [], "nothing starts on the first snapshot");
  assert.ok(existsSync(statePaths(env).docker), "the docker cache is written too");
  w.containers.push(c("fresh", 1, { started: "2026-12-20T11:30:00Z" }));
  let recs = await Rec.run({ command: "./e2e.sh", cwd: "/elsewhere", session_id: "s1", pane: "w5:p2" }, env, at("11:31:00"));
  assert.deepEqual(recs.map((r) => [r.event, r.project, r.pane.label]), [["started", "fresh", "e2e-runner"]]);
  recs = await Rec.run({ command: "docker compose -p old logs", cwd: "/elsewhere", session_id: "s2", pane: "w5:p2" }, env, at("11:32:00"));
  assert.deepEqual(recs.map((r) => [r.event, r.project]), [["touched", "old"]]);
  w.containers.splice(0, 1);
  recs = await Rec.run({ command: "docker compose down", cwd: "/code/old", session_id: "s2", pane: "w5:p2" }, env, at("11:33:00"));
  assert.deepEqual(recs.map((r) => [r.event, r.project]), [["removed", "old"]]);
  assert.equal(readUsage(statePaths(env).usage).length, 3);
});

test("stacks-record run: a failed docker read records nothing", async (t) => {
  const w = await world([c("a", 1)]);
  t.after(() => w.close());
  const env = envOf(w, { STACKS_DOCKER_SOCKET: "/nonexistent.sock" });
  assert.deepEqual(await Rec.run({ command: "docker compose up", cwd: "/", session_id: "s", pane: "w5:p2" }, env), []);
  assert.ok(!existsSync(statePaths(env).snapshot));
});

// ── orphan-check ────────────────────────────────────────────────────────────────────────────────
test("orphan-check hook: SessionEnd unless clear, Stop at most once per 30 minutes", async (t) => {
  const w = await world();
  t.after(() => w.close());
  const s = spy();
  const env = envOf(w);
  assert.equal(Orph.hook({ hook_event_name: "SessionEnd", reason: "clear" }, env, s.fn), "skip: clear keeps the pane");
  assert.equal(Orph.hook({ hook_event_name: "SessionEnd", reason: "prompt_input_exit" }, env, s.fn), "started");
  assert.deepEqual(s.calls[0].input, { delay: Orph.END_DELAY_MS });
  assert.equal(Orph.hook({ hook_event_name: "Stop" }, env, s.fn), "started");
  assert.equal(Orph.hook({ hook_event_name: "Stop" }, env, s.fn), "skip: throttled");
  assert.ok(Orph.throttleElapsed(join(w.dir, "x.last"), Date.now()));
  assert.ok(!Orph.throttleElapsed(join(w.dir, "x.last"), Date.now() + 60_000));
  assert.ok(Orph.throttleElapsed(join(w.dir, "x.last"), Date.now() + Orph.THROTTLE_MS + 1));
});

test("orphan-check run: one notification per orphan and start, none when herdr is away", async (t) => {
  const w = await world([c("orph", 1, { memory: 4.1 * 2 ** 30 }), c("used", 1), c("loose", 1)]);
  t.after(() => w.close());
  const env = envOf(w);
  appendUsage(statePaths(env).usage, [rec("orph", "w1:p1"), rec("used", "w1:p2")] as never);
  w.panes([pane("w1:p2")]);
  assert.deepEqual(await Orph.run({}, env), ["orph"]);
  const notes = w.log("herdr").filter((l) => l.startsWith("notification"));
  assert.deepEqual(notes, ["notification show stacks: orph has no users --body 4.1G in use · open the stacks panel: s stop, d down, x keep"]);
  assert.deepEqual(await Orph.run({}, env), [], "told once per start");

  const w2 = await world([c("orph", 1)]);
  t.after(() => w2.close());
  const env2 = envOf(w2);
  appendUsage(statePaths(env2).usage, [rec("orph", "w1:p1")] as never);
  w2.herdrDown();
  assert.deepEqual(await Orph.run({}, env2), []);
});

test("the hook commands: plain node, errors silenced, never fail the session", () => {
  const h = JSON.parse(readFileSync(join(HOOKS, "hooks.json"), "utf8")).hooks;
  assert.deepEqual(Object.keys(h), ["UserPromptSubmit", "PostToolUse", "Stop", "SessionEnd"]);
  assert.equal(h.PostToolUse[0].matcher, "Bash");
  for (const ev of Object.values(h) as any[]) for (const x of ev[0].hooks)
    assert.match(x.command, /^node "\$\{CLAUDE_PLUGIN_ROOT\}\/hooks\/[a-z-]+\.ts" 2>\/dev\/null \|\| true$/);
  assert.ok(!("SubagentStop" in h), "subagents are left alone");
});

test("marketplace lists the plugin", () => {
  const m = JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", ".claude-plugin", "marketplace.json"), "utf8"));
  assert.deepEqual(m.plugins.find((p: any) => p.name === "herdr-tidy")?.source, "./plugins/herdr-tidy");
  const pj = JSON.parse(readFileSync(join(HOOKS, "..", ".claude-plugin", "plugin.json"), "utf8"));
  assert.deepEqual([pj.name, pj.hooks], ["herdr-tidy", "./hooks/hooks.json"]);
});
