import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HOME, SCOPE, fakeClaude } from "./helpers.ts";

const F = await import("../../plugins/beta/journaler/format.ts");
const A = await import("../../plugins/beta/hooks/activity.ts");
const HOOK = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "plugins", "beta", "hooks", "activity.ts");
const claude = fakeClaude("activity");
claude.set({ time: [], notes: null });

const INTERACTIVE = { HERDR_ENV: "1", CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDE_CODE_SESSION_ATTENDED: "1" };
const cwd = join(SCOPE.codeDirs[0], "billing");

function hook(input: object, env: Record<string, string> = INTERACTIVE) {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(HERDR_|HC_|CLAUDE_CODE_|AUTO_JOURNAL_SKIP)/.test(k)));
  return spawnSync(process.execPath, [HOOK], { input: JSON.stringify(input), env: { ...clean, ...env, HOME }, encoding: "utf8", timeout: 10_000 });
}
const today = () => F.dayOf(new Date());
const logLines = () => {
  const p = F.activityPath("acme", today());
  return existsSync(p) ? readFileSync(p, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
};
async function waitFor(cond: () => boolean, ms = 10_000) {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) return false; await new Promise((r) => setTimeout(r, 100)); }
  return true;
}

test("skipReason: only interactive top-level sessions inside herdr log", () => {
  assert.equal(A.skipReason(INTERACTIVE), undefined);
  assert.equal(A.skipReason({ ...INTERACTIVE, HERDR_ENV: undefined }), "not in Herdr");
  assert.equal(A.skipReason({ ...INTERACTIVE, AUTO_JOURNAL_SKIP: "1" }), "AUTO_JOURNAL_SKIP");
  assert.equal(A.skipReason({ ...INTERACTIVE, CLAUDE_CODE_ENTRYPOINT: "sdk-cli", CLAUDE_CODE_SESSION_ATTENDED: "0" }), "headless");
  assert.equal(A.skipReason({ HERDR_ENV: "1", CLAUDE_CODE_SESSION_ATTENDED: "0" }), "headless");
});

test("hook appends prompt activity and exits 0 on garbage", () => {
  rmSync(F.STATE_DIR, { recursive: true, force: true });
  const base = { session_id: "s1", cwd, transcript_path: join(HOME, "t.jsonl") };
  assert.equal(hook({ ...base, hook_event_name: "UserPromptSubmit", prompt: "hi" }).status, 0);
  assert.equal(hook({ ...base, hook_event_name: "UserPromptSubmit" }, { ...INTERACTIVE, CLAUDE_CODE_ENTRYPOINT: "sdk-cli" }).status, 0);
  assert.equal(hook({ ...base, cwd: "/elsewhere", hook_event_name: "UserPromptSubmit" }).status, 0);
  const bad = spawnSync(process.execPath, [HOOK], { input: "not json", env: { ...process.env, ...INTERACTIVE, HOME } });
  assert.equal(bad.status, 0);
  const rows = logLines();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].event, "prompt");
  assert.equal(rows[0].session_id, "s1");
  assert.equal(rows[0].transcript_path, base.transcript_path);
  assert.match(rows[0].ts, /[+-]\d{2}:\d{2}$/);
});

test("Stop starts the journaler detached once per debounce window; the hook returns at once", async () => {
  rmSync(F.STATE_DIR, { recursive: true, force: true });
  const base = { session_id: "s1", cwd, transcript_path: join(HOME, "t.jsonl") };
  writeFileSync(base.transcript_path, "");
  hook({ ...base, hook_event_name: "UserPromptSubmit" });
  const t0 = Date.now();
  assert.equal(hook({ ...base, hook_event_name: "Stop" }).status, 0);
  assert.ok(Date.now() - t0 < 5000);
  const state = F.journalerStatePath("acme");
  assert.ok(await waitFor(() => existsSync(state)), "journaler ran and saved its state");
  const first = JSON.parse(readFileSync(state, "utf8")).finishedAt;
  // Within the debounce window: no new run.
  hook({ ...base, hook_event_name: "Stop" });
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(JSON.parse(readFileSync(state, "utf8")).finishedAt, first);
  // SessionEnd ignores the debounce.
  hook({ ...base, hook_event_name: "SessionEnd" });
  assert.ok(await waitFor(() => JSON.parse(readFileSync(state, "utf8")).finishedAt !== first), "final run happened");
  assert.deepEqual(logLines().map((r) => r.event), ["prompt", "stop", "stop", "end"]);
  assert.match(readFileSync(join(F.STATE_DIR, "acme", "journaler.log"), "utf8"), /journaler: acme/);
});

test("debounceElapsed", () => {
  rmSync(F.STATE_DIR, { recursive: true, force: true });
  const now = new Date();
  assert.equal(A.debounceElapsed("acme", now), true);
  mkdirSync(join(F.STATE_DIR, "acme"), { recursive: true });
  writeFileSync(F.journalerStatePath("acme"), JSON.stringify({ finishedAt: new Date(now.getTime() - 14 * 60_000).toISOString() }));
  assert.equal(A.debounceElapsed("acme", now), false);
  writeFileSync(F.journalerStatePath("acme"), JSON.stringify({ finishedAt: new Date(now.getTime() - 15 * 60_000).toISOString() }));
  assert.equal(A.debounceElapsed("acme", now), true);
});

const HC = { HC_TERMINAL_ID: "t9", CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDE_CODE_SESSION_ATTENDED: "1" };

test("both Herdr hosts count: the herdr TUI and the desktop app (hc)", () => {
  assert.equal(A.hostOf(INTERACTIVE), "herdr");
  assert.equal(A.hostOf(HC), "hc");
  assert.equal(A.hostOf({ HC_TERMINAL_ID: "" }), undefined);
  assert.equal(A.hostOf({ HERDR_ENV: "0" }), undefined);
  assert.equal(A.skipReason(HC), undefined);
  // HC_TERMINAL_ID leaks into headless children just like HERDR_ENV; they stay excluded.
  assert.equal(A.skipReason({ ...HC, CLAUDE_CODE_ENTRYPOINT: "sdk-cli", CLAUDE_CODE_SESSION_ATTENDED: "0" }), "headless");
  assert.equal(A.skipReason({ ...HC, AUTO_JOURNAL_SKIP: "1" }), "AUTO_JOURNAL_SKIP");
  assert.equal(A.skipReason({ CLAUDE_CODE_ENTRYPOINT: "cli" }), "not in Herdr");
});

test("an hc session logs and its journaler run records the host", async () => {
  rmSync(F.STATE_DIR, { recursive: true, force: true });
  const base = { session_id: "hc1", cwd, transcript_path: join(HOME, "t.jsonl") };
  writeFileSync(base.transcript_path, "");
  assert.equal(hook({ ...base, hook_event_name: "UserPromptSubmit" }, HC).status, 0);
  assert.equal(hook({ ...base, hook_event_name: "Stop" }, HC).status, 0);
  assert.deepEqual(logLines().map((r) => [r.session_id, r.event]), [["hc1", "prompt"], ["hc1", "stop"]]);
  const log = join(F.STATE_DIR, "acme", "journaler.log");
  assert.ok(await waitFor(() => existsSync(log) && /\[host hc\]/.test(readFileSync(log, "utf8"))), "journaler log names the hc host");
  // A headless child inside the same hc terminal is not logged.
  hook({ ...base, session_id: "child", hook_event_name: "UserPromptSubmit" }, { ...HC, CLAUDE_CODE_ENTRYPOINT: "sdk-cli", CLAUDE_CODE_SESSION_ATTENDED: "0" });
  assert.ok(!logLines().some((r) => r.session_id === "child"));
});

// The exact command from hooks.json, run the way Claude Code runs it.
const PLUGIN = join(dirname(HOOK), "..");
const HOOKS = JSON.parse(readFileSync(join(PLUGIN, "hooks", "hooks.json"), "utf8")).hooks;
function hookCommand(event: string, input: object, env: Record<string, string>) {
  const cmd = HOOKS[event][0].hooks[0].command as string;
  const t0 = Date.now();
  const r = spawnSync("/bin/sh", ["-c", cmd], {
    input: JSON.stringify(input), encoding: "utf8", timeout: 10_000,
    env: { PATH: "/usr/bin:/bin", HOME, XDG_CACHE_HOME: join(HOME, "cache-" + Math.random().toString(36).slice(2)), CLAUDE_PLUGIN_ROOT: PLUGIN, ...env },
  });
  return { ...r, ms: Date.now() - t0 };
}

test("hooks.json command: logs with a usable Node on PATH", () => {
  rmSync(F.STATE_DIR, { recursive: true, force: true });
  const r = hookCommand("UserPromptSubmit", { hook_event_name: "UserPromptSubmit", session_id: "cmd1", cwd }, { ...HC, PATH: `${dirname(process.execPath)}:/usr/bin:/bin` });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "", "nothing on stdout: UserPromptSubmit stdout would be injected into the prompt");
  assert.ok(logLines().some((l) => l.session_id === "cmd1"));
});

test("hooks.json command: no usable Node exits 0, quietly on stdout, fast", () => {
  for (const event of ["UserPromptSubmit", "Stop", "SessionEnd"]) {
    // No node on PATH at all: the command fails, `|| true` keeps the hook quiet.
    const r = hookCommand(event, { hook_event_name: event, session_id: "x", cwd }, { ...HC, PATH: "/nonexistent" });
    assert.equal(r.status, 0, `${event} exit ${r.status}: ${r.stderr}`);
    assert.equal(r.stdout, "");
    assert.ok(r.ms < 5000, `${event} took ${r.ms}ms`);
  }
});
