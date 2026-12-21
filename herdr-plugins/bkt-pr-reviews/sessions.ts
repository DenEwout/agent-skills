// Interactive agent sessions on whatever hosts the terminal: the herdr TUI, the Herdr desktop app (herdr-core,
// `hc`), or a plain terminal. Self-contained (Node built-ins only), so other plugins can copy this file as is.
// Hosts and their rules: herdr-plugins/UI.md, "Hosts".
//
//   import { detectHost, hostFor } from "./sessions.ts";
//   const host = hostFor(detectHost());                  // "herdr" | "hc" | "none"
//   const { ref, promptSent, message } = await host.start({
//     name: "pr-api-12", cwd: "/path/to/worktree", argv: ["claude", "--model", "opus"],
//     prompt: "/beta:bkt-pr-review acme/api#12", label: "api#12", workspace: "reviews",
//   });
//   // store `ref` (plain JSON); later, from any process:
//   await hostFor(ref.host).status(ref);   // "idle" | "working" | "blocked" | "unknown" | undefined (gone)
//   await hostFor(ref.host).focus(ref);    // { done } | { attach: argv to run in this terminal } | { message }
//   await hostFor(ref.host).close(ref);
//   await hostFor("herdr").notify("plugin: title", "body");   // false where the host has no notifications
//
// herdr: a tab in a workspace found or created by label, `agent.start` (the agent kind is argv[0]), then
//   `agent.prompt`. If the agent is blocked at startup (folder trust, login) or not ready for a prompt yet,
//   promptSent is false: call prompt() once status() says idle. An agent that already runs under `name` is
//   reused instead of opening a second tab. Requests go over HERDR_SOCKET_PATH (default ~/.config/herdr/herdr.sock).
// hc: `hc run --bg --name <name> --cwd <cwd> --no-parent --no-notify <argv> <prompt>`; the prompt is the
//   program's own first argument, so it doesn't depend on hc delivering a first message. hc starts programs
//   with its own login environment, not the caller's, so argv[0] is resolved to an absolute path first. hc has no per-run
//   env: `env` is applied by wrapping argv in `env K=V ...`, which makes hc see the program as `env`, so
//   prefer passing nothing through env. Focus is `hc attach <name>` in the current terminal (ctrl+\ detaches).
// none: nothing is started; `message` and focus() give the shell command to run by hand.
import { execFile } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { basename, delimiter, isAbsolute, join } from "node:path";

export type HostKind = "herdr" | "hc" | "none";
export type AgentState = "idle" | "working" | "blocked" | "unknown" | undefined; // undefined: the session is gone

/** What a session is, as plain JSON to store and hand to hostFor(ref.host) later. */
export interface SessionRef {
  host: HostKind;
  name: string;
  cwd: string;
  command?: string; // the shell command (none host; also kept for display)
  tabId?: string; paneId?: string; // herdr
  address?: string; // hc, e.g. t7
}
export interface StartOptions {
  name: string; // unique per host: a lowercase letter, then a-z 0-9 - _, 32 at most (herdr refuses anything else)
  cwd: string;
  argv: string[]; // the agent command, e.g. ["claude", "--model", "opus"]
  prompt?: string; // first prompt
  env?: Record<string, string>;
  label?: string; // herdr tab label (default: name)
  workspace?: string; // herdr workspace label (default "agents"); created when missing
}
export interface StartResult { ref: SessionRef; promptSent: boolean; message?: string }
export type FocusResult = { done: true } | { attach: string[] } | { message: string };

export interface Host {
  kind: HostKind;
  start(o: StartOptions): Promise<StartResult>;
  prompt(ref: SessionRef, text: string): Promise<void>;
  status(ref: SessionRef): Promise<AgentState>;
  focus(ref: SessionRef): Promise<FocusResult>;
  close(ref: SessionRef): Promise<void>;
  notify(title: string, body?: string): Promise<boolean>;
}

/** The host of this process: herdr TUI first (it may run inside an hc terminal), then the desktop app. */
export function detectHost(env: NodeJS.ProcessEnv = process.env): HostKind {
  if (env.HERDR_ENV === "1") return "herdr";
  if (env.HC_TERMINAL_ID) return "hc";
  return "none";
}

export interface HostDeps {
  herdrCall?: (method: string, params: object) => Promise<any>;
  run?: (cmd: string, args: string[]) => Promise<string>; // for hc
}
export function hostFor(kind: HostKind, deps: HostDeps = {}): Host {
  if (kind === "herdr") return herdrHost(deps.herdrCall ?? herdrCall);
  if (kind === "hc") return hcHost(deps.run ?? runCmd);
  return noneHost();
}

// ── shell quoting, for commands shown to people ──────────────────────────────────────────────────
export const shq = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);
export function shellCommand(o: StartOptions): string {
  const env = Object.entries(o.env ?? {}).map(([k, v]) => `${k}=${shq(v)}`);
  return [`cd ${shq(o.cwd)} &&`, ...env, ...o.argv.map(shq), ...(o.prompt ? [shq(o.prompt)] : [])].join(" ");
}

// ── herdr TUI ───────────────────────────────────────────────────────────────────────────────────
const SHELL_RETRY_MS = +(process.env.SESSIONS_SHELL_RETRY_MS ?? 700);
let seq = 0;
export function herdrCall(method: string, params: object, timeoutMs = 8000): Promise<any> {
  const socket = process.env.HERDR_SOCKET_PATH ||
    (existsSync(join(homedir(), ".config", "herdr", "herdr.sock")) ? join(homedir(), ".config", "herdr", "herdr.sock") : "");
  return new Promise((resolve, reject) => {
    if (!socket) return reject(new Error("no herdr socket"));
    const c = createConnection(socket);
    let buf = "";
    const timer = setTimeout(() => { c.destroy(); reject(new Error(`${method} timed out`)); }, timeoutMs);
    c.on("connect", () => c.write(JSON.stringify({ id: `sessions:${process.pid}:${++seq}`, method, params }) + "\n"));
    c.on("data", (d) => {
      buf += d.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      clearTimeout(timer);
      c.end();
      try {
        const r = JSON.parse(buf.slice(0, nl));
        if (r.error) reject(new Error(r.error.message ?? r.error.code ?? JSON.stringify(r.error)));
        else resolve(r.result);
      } catch (e) { reject(e); }
    });
    c.on("error", (e) => { clearTimeout(timer); reject(e); });
  });
}

function herdrHost(call: (m: string, p: object) => Promise<any>): Host {
  // The session exists by now, so a prompt that can't be delivered yet (the agent is still starting, or asks
  // something first) is not a failed start: the caller sends it with prompt() once status() says idle.
  async function firstPrompt(ref: SessionRef, o: StartOptions): Promise<StartResult> {
    if (!o.prompt) return { ref, promptSent: false };
    try { await call("agent.prompt", { target: o.name, text: o.prompt }); }
    catch (e) { return { ref, promptSent: false, message: `prompt not sent yet: ${(e as Error).message}` }; }
    return { ref, promptSent: true };
  }
  // A tab that was just created may not have its shell up yet: herdr then says the pane "is not an available
  // shell". That passes within a second or two, so try again a few times.
  async function startAgent(o: StartOptions, paneId: string) {
    for (let attempt = 0; ; attempt++) {
      try {
        await call("agent.start", { name: o.name, kind: basename(o.argv[0]), pane_id: paneId, args: o.argv.slice(1), timeout_ms: 60_000 });
        return;
      } catch (e) {
        if (attempt >= 5 || !/not an available shell/.test((e as Error).message)) throw e;
        await new Promise((r) => setTimeout(r, SHELL_RETRY_MS));
      }
    }
  }
  return {
    kind: "herdr",
    async start(o) {
      // A session with this name is still there (an earlier start we lost track of, a retry): use it. A second
      // tab couldn't run an agent under the same name anyway.
      const old = await call("agent.get", { target: o.name }).then((r) => r?.agent, () => undefined);
      if (old?.pane_id)
        return firstPrompt({ host: "herdr", name: o.name, cwd: old.cwd ?? o.cwd, command: shellCommand(o), tabId: old.tab_id, paneId: old.pane_id }, o);
      const label = o.workspace ?? "agents";
      const list = await call("workspace.list", {});
      let ws = (list.workspaces ?? []).find((w: any) => w.label === label)?.workspace_id;
      if (!ws) ws = (await call("workspace.create", { label, cwd: o.cwd, focus: false })).workspace.workspace_id;
      const tab = await call("tab.create", { workspace_id: ws, cwd: o.cwd, label: o.label ?? o.name, focus: false, env: o.env ?? {} });
      const ref: SessionRef = { host: "herdr", name: o.name, cwd: o.cwd, command: shellCommand(o), tabId: tab.tab.tab_id, paneId: tab.root_pane.pane_id };
      try {
        await startAgent(o, ref.paneId!);
      } catch (e) {
        // An agent runs in the pane but isn't ready (it asks something at startup): keep the session, the
        // prompt follows once it is idle. No agent in the pane: nothing started, so don't leave an empty tab
        // behind that looks like a session.
        const pane = await call("pane.get", { pane_id: ref.paneId }).then((r) => r?.pane, () => undefined);
        if (pane?.agent) return { ref, promptSent: false, message: `agent not ready: ${(e as Error).message}` };
        await call("tab.close", { tab_id: ref.tabId }).catch(() => {});
        throw new Error(`agent didn't start: ${(e as Error).message}`);
      }
      return firstPrompt(ref, o);
    },
    async prompt(ref, text) { await call("agent.prompt", { target: ref.name, text }); },
    async status(ref) {
      try {
        const s = (await call("pane.get", { pane_id: ref.paneId })).pane?.agent_status;
        return s === "done" ? "idle" : s === "idle" || s === "working" || s === "blocked" ? s : "unknown";
      } catch { return undefined; }
    },
    async focus(ref) {
      try { await call("agent.focus", { target: ref.name }); return { done: true }; } catch { /* not an agent (anymore) */ }
      try {
        await call("tab.focus", { tab_id: ref.tabId });
        await call("pane.focus", { pane_id: ref.paneId });
        return { done: true };
      } catch { return { message: "session is gone" }; }
    },
    async close(ref) { if (ref.tabId) await call("tab.close", { tab_id: ref.tabId }).catch(() => {}); },
    async notify(title, body) {
      try { await call("notification.show", { title: title.slice(0, 80), body: body?.slice(0, 240), sound: "request" }); return true; }
      catch { return false; }
    },
  };
}

// ── Herdr desktop app (hc) ──────────────────────────────────────────────────────────────────────
/** argv[0] as an absolute path from this process's PATH (hc starts programs with its login environment). */
export function which(cmd: string, path = process.env.PATH ?? ""): string {
  if (isAbsolute(cmd) || cmd.includes("/")) return cmd;
  for (const dir of path.split(delimiter).filter(Boolean)) {
    try { accessSync(join(dir, cmd), constants.X_OK); return join(dir, cmd); } catch { /* next */ }
  }
  return cmd;
}
const runCmd = (cmd: string, args: string[]) => new Promise<string>((resolve, reject) =>
  execFile(cmd, args, { timeout: 60_000, maxBuffer: 8 << 20 }, (e, out, err) =>
    e ? reject(new Error((err || out || e.message).toString().trim().split("\n").pop()!)) : resolve(out.toString())));

function hcHost(run: (cmd: string, args: string[]) => Promise<string>): Host {
  const get = async (ref: SessionRef) => JSON.parse(await run("hc", ["get", ref.address ?? ref.name, "--json"]));
  return {
    kind: "hc",
    async start(o) {
      const env = Object.entries(o.env ?? {});
      const program = [which(o.argv[0]), ...o.argv.slice(1)];
      const argv = [...(env.length ? ["env", ...env.map(([k, v]) => `${k}=${v}`)] : []), ...program, ...(o.prompt ? [o.prompt] : [])];
      const r = JSON.parse(await run("hc", ["run", "--bg", "--json", "--name", o.name, "--cwd", o.cwd, "--no-parent", "--no-notify", "--", ...argv]));
      return { ref: { host: "hc", name: o.name, cwd: o.cwd, command: shellCommand(o), address: r.address }, promptSent: !!o.prompt };
    },
    async prompt(ref, text) { await run("hc", ["send", ref.address ?? ref.name, text]); },
    async status(ref) {
      try {
        const t = await get(ref);
        if (t.state !== "live") return undefined;
        const s = t.status;
        return s === "working" ? "working" : s === "blocked" || s === "error" ? "blocked" : s === "idle" || s === "done" ? "idle" : "unknown";
      } catch { return undefined; }
    },
    async focus(ref) { return { attach: ["hc", "attach", ref.address ?? ref.name] }; },
    async close(ref) {
      await run("hc", ["kill", ref.address ?? ref.name]).catch(() => {});
      await run("hc", ["rm", ref.address ?? ref.name]).catch(() => {});
    },
    async notify() { return false; },
  };
}

// ── plain terminal ──────────────────────────────────────────────────────────────────────────────
function noneHost(): Host {
  return {
    kind: "none",
    async start(o) {
      const command = shellCommand(o);
      return { ref: { host: "none", name: o.name, cwd: o.cwd, command }, promptSent: false, message: `run: ${command}` };
    },
    async prompt() { /* nothing to send to */ },
    async status() { return "unknown"; },
    async focus(ref) { return { message: `run: ${ref.command ?? `cd ${shq(ref.cwd)}`}` }; },
    async close() { /* nothing started */ },
    async notify() { return false; },
  };
}
