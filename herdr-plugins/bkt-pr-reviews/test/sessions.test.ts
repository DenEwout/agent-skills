import assert from "node:assert/strict";
import { test } from "node:test";
import { detectHost, hostFor, shellCommand, which } from "../sessions.ts";

const opts = { name: "pr-api-1", cwd: "/w t", argv: ["claude", "--model", "opus"], prompt: "/beta:x acme/api#1", label: "api#1", workspace: "reviews" };

test("detectHost: herdr TUI wins (it can run inside an hc terminal), then hc, else none", () => {
  assert.equal(detectHost({ HERDR_ENV: "1", HC_TERMINAL_ID: "t1" }), "herdr");
  assert.equal(detectHost({ HC_TERMINAL_ID: "t1" }), "hc");
  assert.equal(detectHost({}), "none");
});

test("shellCommand quotes what needs quoting", () => {
  assert.equal(shellCommand({ ...opts, env: { A: "b c" } }), `cd '/w t' && A='b c' claude --model opus '/beta:x acme/api#1'`);
  assert.equal(shellCommand({ ...opts, prompt: "it's" }), `cd '/w t' && claude --model opus 'it'\\''s'`);
});

test("herdr: workspace reused, tab, agent.start with argv, prompt; status, focus, close, notify", async () => {
  const calls: [string, any][] = [];
  let status = "working";
  const herdrCall = async (m: string, p: any) => {
    calls.push([m, p]);
    if (m === "workspace.list") return { workspaces: [{ label: "reviews", workspace_id: "w2" }] };
    if (m === "tab.create") return { tab: { tab_id: "w2:t4" }, root_pane: { pane_id: "w2:p7" } };
    if (m === "pane.get") { if (status === "gone") throw new Error("pane_not_found"); return { pane: { agent_status: status } }; }
    return {};
  };
  const h = hostFor("herdr", { herdrCall });
  const { ref, promptSent } = await h.start({ ...opts, env: { K: "v" } });
  assert.equal(promptSent, true);
  assert.deepEqual(calls.map(([m]) => m), ["workspace.list", "tab.create", "agent.start", "agent.prompt"]);
  assert.deepEqual(calls[1][1], { workspace_id: "w2", cwd: "/w t", label: "api#1", focus: false, env: { K: "v" } });
  assert.deepEqual(calls[2][1], { name: "pr-api-1", kind: "claude", pane_id: "w2:p7", args: ["--model", "opus"], timeout_ms: 60000 });
  assert.equal(await h.status(ref), "working");
  status = "done";
  assert.equal(await h.status(ref), "idle");
  assert.deepEqual(await h.focus(ref), { done: true });
  assert.deepEqual(calls.at(-1), ["agent.focus", { target: "pr-api-1" }]);
  await h.close(ref);
  assert.deepEqual(calls.at(-1), ["tab.close", { tab_id: "w2:t4" }]);
  status = "gone";
  assert.equal(await h.status(ref), undefined);
  assert.equal(await h.notify("x: y"), true);
});

test("herdr: agent blocked at startup → started without the prompt", async () => {
  const herdrCall = async (m: string) => {
    if (m === "workspace.list") return { workspaces: [] };
    if (m === "workspace.create") return { workspace: { workspace_id: "w3" } };
    if (m === "tab.create") return { tab: { tab_id: "w3:t1" }, root_pane: { pane_id: "w3:p1" } };
    if (m === "agent.start") throw new Error("agent_not_ready: blocked during startup");
    return {};
  };
  const r = await hostFor("herdr", { herdrCall }).start(opts);
  assert.equal(r.promptSent, false);
  assert.match(r.message!, /blocked/);
});

test("hc: run with name, cwd and the prompt as argument; get maps states; focus is attach; close kills and removes", async () => {
  const runs: string[][] = [];
  let t: any = { state: "live", status: "blocked" };
  const run = async (_c: string, a: string[]) => {
    runs.push(a);
    if (a[0] === "run") return JSON.stringify({ address: "t9", agent: "claude", name: "pr-api-1", state: "live" });
    if (a[0] === "get") return JSON.stringify(t);
    return "{}";
  };
  const h = hostFor("hc", { run });
  const { ref, promptSent } = await h.start(opts);
  assert.ok(promptSent);
  assert.deepEqual(runs[0], ["run", "--bg", "--json", "--name", "pr-api-1", "--cwd", "/w t", "--no-parent", "--no-notify", "--", which("claude"), "--model", "opus", "/beta:x acme/api#1"]);
  assert.equal(await h.status(ref), "blocked");
  t = { state: "live", status: null };
  assert.equal(await h.status(ref), "unknown");
  t = { state: "finished" };
  assert.equal(await h.status(ref), undefined);
  assert.deepEqual(await h.focus(ref), { attach: ["hc", "attach", "t9"] });
  await h.prompt(ref, "go on");
  assert.deepEqual(runs.at(-1), ["send", "t9", "go on"]);
  await h.close(ref);
  assert.deepEqual(runs.slice(-2), [["kill", "t9"], ["rm", "t9"]]);
  assert.equal(await h.notify("x"), false);
  // env would hide the agent from hc behind `env`, so it is only used when asked for
  await h.start({ ...opts, env: { A: "1" } });
  assert.deepEqual(runs.at(-1)!.slice(10, 13), ["env", "A=1", which("claude")]);
});

test("which: absolute path from PATH, unchanged when not found or already a path", () => {
  assert.equal(which("sh", "/nonexistent:/bin"), "/bin/sh");
  assert.equal(which("no-such-program-xyz", "/bin"), "no-such-program-xyz");
  assert.equal(which("./x", "/bin"), "./x");
});

test("none: nothing starts; the command to run is the message and the focus answer", async () => {
  const h = hostFor("none");
  const r = await h.start(opts);
  assert.equal(r.promptSent, false);
  assert.equal(r.message, `run: cd '/w t' && claude --model opus '/beta:x acme/api#1'`);
  assert.deepEqual(await h.focus(r.ref), { message: r.message });
  assert.equal(await h.status(r.ref), "unknown");
});
