import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { which } from "../sessions.ts";
import { defaults, fileOf, keyOf, parseConfig, parseKey } from "../config.ts";
import {
  agentName, cleanup, promptFor, queue, readReview, readReviews, schedule, sessionDir, statusOf, toStart, updateReview, type Review,
} from "../reviews.ts";
import type { PrEntry } from "../poll.ts";

const SES = { host: "herdr" as const, name: "pr-api-1", cwd: "/w", tabId: "w1:t1", paneId: "w1:p1" };
const R = (o: Partial<Review>): Review => ({ key: "acme/api#1", mode: "review", phase: "started", queuedAt: "2026-12-20T10:00:00Z", promptSent: true, host: "herdr", session: SES, ...o });

test("statusOf: every row status from record and herdr agent state", () => {
  assert.deepEqual(statusOf(undefined, undefined), { status: "new" });
  assert.equal(statusOf(R({ phase: "queued" }), undefined).status, "queued");
  assert.deepEqual(statusOf(R({ phase: "failed", error: "no clone" }), undefined), { status: "failed", detail: "no clone" });
  assert.equal(statusOf(R({}), "working").status, "running");
  assert.equal(statusOf(R({ promptSent: false }), "idle").status, "running");
  assert.equal(statusOf(R({ report: { status: "ready", at: "t" } }), "blocked").status, "waiting", "a permission prompt is never silently done");
  assert.equal(statusOf(R({ report: { status: "ready", at: "t" } }), "idle").status, "ready");
  assert.equal(statusOf(R({ report: { status: "posted", at: "t" } }), "idle").status, "posted");
  assert.deepEqual(statusOf(R({}), "idle"), { status: "waiting", detail: "session stopped without a report" });
  assert.equal(statusOf(R({}), undefined).status, "failed", "pane gone before a report");
  assert.equal(statusOf(R({ report: { status: "ready", at: "t" } }), undefined).status, "ready");
  assert.equal(statusOf(R({ session: undefined, report: { status: "running", at: "t" } }), undefined).status, "running", "hand-started session: no host to ask");
  const manual = statusOf(R({ host: "none", session: { host: "none", name: "pr-api-1", cwd: "/w", command: "cd /w && claude x" } }), "unknown");
  assert.deepEqual(manual, { status: "waiting", detail: "run it yourself: cd /w && claude x" }, "plain terminal: the command to run");
});

test("toStart: at most maxParallel running, oldest first; Enter starts regardless", () => {
  const q = (key: string, at: string, now?: boolean) => R({ key, phase: "queued", queuedAt: at, now });
  const running = R({ key: "acme/a#1" });
  const all = [running, q("acme/b#2", "t3"), q("acme/c#3", "t1"), q("acme/d#4", "t2")];
  assert.deepEqual(toStart(all, { "acme/a#1": "working" }, 2).map((r) => r.key), ["acme/c#3"]);
  assert.deepEqual(toStart(all, { "acme/a#1": "idle" }, 2).map((r) => r.key), ["acme/c#3", "acme/d#4"], "an idle (ready) session holds no slot");
  assert.deepEqual(toStart([...all, q("acme/e#5", "t9", true)], { "acme/a#1": "working" }, 1).map((r) => r.key), ["acme/e#5"]);
});

test("records: queue, re-queue an existing session, atomic update and delete", () => {
  const dir = mkdtempSync(join(tmpdir(), "bkt-reviews-"));
  queue(dir, "acme/api#1", "review", "t1", false, "hc");
  assert.equal(readReview(dir, "acme/api#1")!.phase, "queued");
  assert.equal(readReview(dir, "acme/api#1")!.host, "hc", "the host is the one of the view that queued it");
  updateReview(dir, "acme/api#1", (r) => ({ ...r!, phase: "started", promptSent: true, session: { host: "hc", name: "pr-api-1", cwd: "/w" }, report: { status: "ready", at: "t2" } }));
  const again = queue(dir, "acme/api#1", "review", "t3");
  assert.equal(again.phase, "started");
  assert.equal(again.promptSent, false, "the scheduler re-prompts the existing session");
  assert.equal(again.report, undefined);
  assert.deepEqual(Object.keys(readReviews(dir)), ["acme/api#1"]);
  assert.deepEqual(readdirSync(dir), [fileOf("acme/api#1")]);
  updateReview(dir, "acme/api#1", () => undefined);
  assert.deepEqual(readdirSync(dir), []);
});

test("names: prompt per mode, agent name, key parsing", () => {
  assert.equal(promptFor(R({})), "/beta:bkt-pr-review acme/api#1");
  assert.equal(promptFor(R({ mode: "feedback" })), "/beta:bkt-pr-review feedback acme/api#1");
  assert.equal(agentName("acme/portal.backend#17"), "pr-portal-backend-17");
  assert.deepEqual(parseKey("acme/billing#369"), { workspace: "acme", repo: "billing", id: 369 });
  assert.deepEqual(parseKey("billing#3", "acme"), { workspace: "acme", repo: "billing", id: 3 });
  assert.equal(parseKey("billing 3"), undefined);
  assert.equal(keyOf("a", "b", 1), "a/b#1");
});

test("config: defaults, overrides, bad values warned", () => {
  const { config, warnings } = parseConfig(`
    workspace = "acme"   # comment
    clone_root = "/tmp/code"
    max_parallel_reviews = 3
    call_budget = 5000
    icons = "nerd"
    colour = "red"
  `);
  assert.equal(config.workspace, "acme");
  assert.equal(config.cloneRoot, "/tmp/code");
  assert.equal(config.worktreeRoot, "/tmp/code/.pr-reviews");
  assert.equal(config.maxParallelReviews, 3);
  assert.equal(config.callBudget, defaults().callBudget, "above half the Bitbucket limit is refused");
  assert.equal(config.icons, "nerd");
  assert.equal(warnings.length, 2);
});

// ── sessions against a local git repo and a fake herdr ─────────────────────────────────────────
function gitWorld() {
  const root = mkdtempSync(join(tmpdir(), "bkt-session-"));
  const origin = join(root, "origin.git");
  const g = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, stdio: "pipe" }).toString();
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  const seed = join(root, "seed");
  execFileSync("git", ["clone", "-q", origin, seed], { stdio: "pipe" });
  g(seed, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init");
  g(seed, "push", "-q", "origin", "HEAD:main", "HEAD:feature/x");
  const cloneRoot = join(root, "code");
  execFileSync("git", ["clone", "-q", origin, join(cloneRoot, "api")], { stdio: "pipe" });
  return { root, cloneRoot, g };
}
function fakeHerdr() {
  const calls: [string, any][] = [];
  const agents: Record<string, string> = {};
  const call = async (m: string, p: any) => {
    calls.push([m, p]);
    switch (m) {
      case "workspace.list": return { workspaces: [] };
      case "workspace.create": return { workspace: { workspace_id: "w9" } };
      case "tab.create": return { tab: { tab_id: "w9:t2" }, root_pane: { pane_id: "w9:p2" } };
      case "agent.start": agents["w9:p2"] = "idle"; return { agent: {} };
      case "agent.prompt": agents["w9:p2"] = "working"; return { agent: {} };
      case "pane.get": if (!agents[p.pane_id]) throw new Error("pane_not_found"); return { pane: { agent_status: agents[p.pane_id] } };
      case "tab.close": delete agents["w9:p2"]; return {};
    }
    return {};
  };
  return { call, calls };
}
const PR: PrEntry = {
  key: "acme/api#1", workspace: "acme", repo: "api", id: 1, title: "t", author: { uuid: "{ann}" }, url: "u",
  source: "feature/x", target: "main", created_on: "t", updated_on: "t", reviewer: true,
};

test("session: queued review gets a detached worktree, a tab in the clone root and claude, then gets the skill prompt", async () => {
  const w = gitWorld();
  const h = fakeHerdr();
  const cfg = { ...defaults(), workspace: "acme", cloneRoot: w.cloneRoot, worktreeRoot: join(w.cloneRoot, ".pr-reviews") };
  const dir = join(w.root, "reviews");
  queue(dir, PR.key, "review", "t1", false, "herdr");
  const branchesBefore = w.g(join(w.cloneRoot, "api"), "branch", "--list");
  await schedule({ cfg, dir, hostDeps: { herdrCall: h.call }, env: { BKT_PR_REVIEWS_STATE: "x" }, log: () => {} }, { [PR.key]: PR });
  const r = readReview(dir, PR.key)!;
  assert.equal(r.phase, "started", r.error);
  assert.equal(r.promptSent, true);
  assert.ok(existsSync(join(cfg.worktreeRoot, "api-pr-1")));
  assert.equal(w.g(join(w.cloneRoot, "api"), "branch", "--list"), branchesBefore, "no local branch created in my clone");
  const m = h.calls.map(([x]) => x);
  assert.deepEqual(m.filter((x) => !x.startsWith("pane.")), ["agent.get", "workspace.list", "workspace.create", "tab.create", "agent.start", "agent.prompt"]);
  assert.equal(r.session!.host, "herdr");
  assert.equal(r.session!.paneId, "w9:p2");
  assert.deepEqual(h.calls.find(([x]) => x === "tab.create")![1], { workspace_id: "w9", cwd: cfg.cloneRoot, label: "api#1", focus: false, env: { BKT_PR_REVIEWS_STATE: "x" } }, "the session starts in the clone root, not in the worktree");
  assert.equal(r.worktree, join(cfg.worktreeRoot, "api-pr-1"));
  assert.equal(sessionDir(cfg, "/elsewhere/api-pr-1"), "/elsewhere/api-pr-1", "a worktree outside the clone root is the session's folder");
  assert.deepEqual(h.calls.find(([x]) => x === "agent.start")![1].args, ["--model", "opus", "--effort", "medium"]);
  assert.equal(h.calls.find(([x]) => x === "agent.prompt")![1].text, "/beta:bkt-pr-review acme/api#1");

  // dirty worktree: left alone
  writeFileSync(join(cfg.worktreeRoot, "api-pr-1", "scratch.txt"), "x");
  const deps = { cfg, dir, hostDeps: { herdrCall: h.call }, env: {}, log: () => {} };
  assert.deepEqual(await cleanup(deps, PR.key), { ok: false, message: "worktree has changes, left alone" });
  assert.equal(readReview(dir, PR.key)!.dirty, true);
  execFileSync("rm", [join(cfg.worktreeRoot, "api-pr-1", "scratch.txt")]);
  assert.deepEqual(await cleanup(deps, PR.key), { ok: true, message: "worktree removed" });
  assert.ok(!existsSync(join(cfg.worktreeRoot, "api-pr-1")));
  assert.ok(existsSync(join(w.cloneRoot, "api")), "the clone stays");
  assert.equal(readReview(dir, PR.key), undefined);
});

test("session: hc starts a named terminal in the clone root with the prompt as claude's argument; none prints the command", async () => {
  for (const host of ["hc", "none"] as const) {
    const w = gitWorld();
    const cfg = { ...defaults(), workspace: "acme", cloneRoot: w.cloneRoot, worktreeRoot: join(w.cloneRoot, ".pr-reviews") };
    const dir = join(w.root, "reviews");
    const hc: string[][] = [];
    const run = async (_cmd: string, args: string[]) => {
      hc.push(args);
      if (args[0] === "run") return JSON.stringify({ address: "t5", name: args[args.indexOf("--name") + 1], state: "live" });
      if (args[0] === "get") return JSON.stringify({ state: "live", status: "working" });
      return "{}";
    };
    queue(dir, PR.key, "review", "t1", false, host);
    await schedule({ cfg, dir, hostDeps: { run }, env: { SECRET: "not for hc" }, log: () => {} }, { [PR.key]: PR });
    const r = readReview(dir, PR.key)!;
    assert.equal(r.phase, "started", r.error);
    assert.equal(r.session!.host, host);
    assert.equal(r.worktree, join(cfg.worktreeRoot, "api-pr-1"));
    if (host === "hc") {
      assert.deepEqual(hc[0], ["run", "--bg", "--json", "--name", "pr-api-1", "--cwd", cfg.cloneRoot, "--no-parent", "--no-notify", "--",
        which("claude"), "--model", "opus", "--effort", "medium", "/beta:bkt-pr-review acme/api#1"]);
      assert.equal(r.promptSent, true);
      assert.equal(r.session!.address, "t5");
    } else {
      assert.equal(hc.length, 0);
      assert.equal(r.session!.command, `cd ${cfg.cloneRoot} && claude --model opus --effort medium '/beta:bkt-pr-review acme/api#1'`);
      assert.equal(statusOf(r, "unknown").status, "waiting");
    }
  }
});

test("session: a review whose session is gone before it got its prompt starts again", async () => {
  const w = gitWorld();
  const h = fakeHerdr();
  const cfg = { ...defaults(), workspace: "acme", cloneRoot: w.cloneRoot, worktreeRoot: join(w.cloneRoot, ".pr-reviews") };
  const dir = join(w.root, "reviews");
  const logs: string[] = [];
  queue(dir, PR.key, "review", "t1", false, "herdr");
  // as left behind by a start into a tab that was closed since: started, no prompt, a pane herdr doesn't know
  updateReview(dir, PR.key, (r) => ({ ...r!, phase: "started", promptSent: false, session: { host: "herdr", name: "pr-api-1", cwd: "/w", tabId: "w1:t3", paneId: "w1:p3" } }));
  await schedule({ cfg, dir, hostDeps: { herdrCall: h.call }, env: {}, log: (s) => logs.push(s) }, { [PR.key]: PR });
  const r = readReview(dir, PR.key)!;
  assert.deepEqual([r.phase, r.promptSent, r.session!.paneId], ["started", true, "w9:p2"]);
  assert.match(logs.join("\n"), /is gone before it got its prompt/);
});

test("agentName fits the hosts' 32 characters: long repo names are cut and stay apart", () => {
  assert.equal(agentName("acme/api#1"), "pr-api-1");
  assert.equal(agentName("acme/documents-service#17"), "pr-documents-service-17");
  const long = agentName("acme/customer-invoicing-portal-web#177"), other = agentName("acme/customer-invoicing-portal-api#177");
  for (const n of [long, other, agentName("acme/" + "x".repeat(80) + "#123456")]) assert.match(n, /^[a-z][a-z0-9_-]{0,31}$/, n);
  assert.match(long, /^pr-customer-invoicing-p-[a-z0-9]{4}-177$/);
  assert.notEqual(long, other);
  assert.equal(agentName("acme/customer-invoicing-portal-web#177"), long, "stable");
});

test("schedule tells how many sessions still wait for their first prompt, and sends it once the agent is idle", async () => {
  const w = gitWorld();
  const h = fakeHerdr();
  let ready = false;
  const call = async (m: string, p: any) => {
    if (m === "agent.prompt" && !ready) { h.calls.push([m, p]); throw new Error("agent pr-api-1 is not an active named agent"); }
    return h.call(m, p);
  };
  const cfg = { ...defaults(), workspace: "acme", cloneRoot: w.cloneRoot, worktreeRoot: join(w.cloneRoot, ".pr-reviews") };
  const dir = join(w.root, "reviews");
  const deps = { cfg, dir, hostDeps: { herdrCall: call }, env: {}, log: () => {} };
  queue(dir, PR.key, "review", "t1", false, "herdr");
  assert.equal((await schedule(deps, { [PR.key]: PR })).pending, 1);
  assert.equal(readReview(dir, PR.key)!.promptSent, false);
  ready = true;
  assert.equal((await schedule(deps, { [PR.key]: PR })).pending, 0);
  assert.equal(readReview(dir, PR.key)!.promptSent, true);
});

test("session: a failed start is recorded with its reason", async () => {
  const w = gitWorld();
  const h = fakeHerdr();
  const cfg = { ...defaults(), workspace: "acme", cloneRoot: w.cloneRoot, worktreeRoot: join(w.cloneRoot, ".pr-reviews") };
  const dir = join(w.root, "reviews");
  queue(dir, PR.key, "review", "t1", false, "herdr");
  await schedule({ cfg, dir, hostDeps: { herdrCall: h.call }, env: {}, log: () => {} }, { [PR.key]: { ...PR, source: "feature/missing" } });
  const r = readReview(dir, PR.key)!;
  assert.equal(r.phase, "failed");
  assert.match(r.error!, /feature\/missing|couldn't find|fatal/);
});
