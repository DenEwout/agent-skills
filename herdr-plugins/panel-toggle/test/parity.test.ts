// The native toggle must do exactly what the Node toggle does. Each scenario runs both against a fake herdr
// socket, in separate state dirs, and compares the requests they send and the files they leave behind.
// Skipped when the binary hasn't been built (`sh build.sh`).
//   node --test herdr-plugins/panel-toggle/test/parity.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const plugins = join(here, "..", "..");
const BIN = join(here, "..", "target", "release", "panel-toggle");
const TAB = "w1:t1";

interface Rect { x: number; y: number; width: number; height: number }
interface World { cols: number; panes: { id: string; rect: Rect }[]; splits: { id: string; direction: string; ratio: number; rect: Rect }[]; zoomed: boolean; next: number }
const world = (cols: number, extra: World["panes"] = []): World =>
  ({ cols, panes: [{ id: "w1:p1", rect: { x: 0, y: 0, width: cols - extra.reduce((n, p) => Math.max(n, p.rect.width), 0), height: 46 } }, ...extra], splits: [], zoomed: false, next: 20 });

/** A herdr that knows panes, one right split and zoom: enough for every branch of the toggle. */
function fakeHerdr(sock: string, w: World, seen: any[]): Promise<Server> {
  const reply = (method: string, p: any): any => {
    const pane = w.panes.find((x) => x.id === p.pane_id);
    switch (method) {
      case "pane.get": if (!pane) throw { code: "pane_not_found", message: `pane ${p.pane_id} not found` }; return { pane: { pane_id: pane.id, tab_id: TAB } };
      case "pane.layout": return { layout: { zoomed: w.zoomed, area: { x: 0, y: 0, width: w.cols, height: 46 }, panes: w.panes.map((x) => ({ pane_id: x.id, rect: x.rect })), splits: w.splits } };
      case "plugin.pane.open": {
        const t = w.panes.find((x) => x.id === p.target_pane_id)!;
        const id = `w1:p${w.next++}`;
        if (p.direction === "down") {
          const h = t.rect.height / 2;
          w.panes.push({ id, rect: { ...t.rect, y: t.rect.y + h, height: h } });
          t.rect.height = h;
        } else {
          const full = { ...t.rect }, half = Math.floor(t.rect.width / 2);
          t.rect.width = full.width - half;
          w.panes.push({ id, rect: { ...full, x: full.x + t.rect.width, width: half } });
          w.splits.push({ id: "split_0_root", direction: "right", ratio: 0.5, rect: full });
        }
        return { plugin_pane: { pane: { pane_id: id, tab_id: TAB } } };
      }
      case "layout.set_split_ratio": {
        const s = w.splits[0], left = Math.round(s.rect.width * p.ratio);
        s.ratio = p.ratio;
        const [a, b] = w.panes.filter((x) => x.rect.y === s.rect.y && x.rect.height === s.rect.height).sort((m, n) => m.rect.x - n.rect.x);
        a.rect.width = left; b.rect.x = s.rect.x + left; b.rect.width = s.rect.width - left;
        return {};
      }
      case "pane.zoom": w.zoomed = p.mode === "on"; return {};
      case "plugin.pane.close": w.panes = w.panes.filter((x) => x.id !== p.pane_id); return {};
      default: return {}; // pane.focus, plugin.pane.focus
    }
  };
  const srv = createServer((c) => {
    let buf = "";
    c.on("data", (d) => {
      buf += d;
      if (!buf.includes("\n")) return;
      const req = JSON.parse(buf.trim());
      seen.push([req.method, req.params]);
      assert.match(req.id, /^journal:\d+:\d+$/);
      let out: any;
      try { out = { id: req.id, result: reply(req.method, req.params) }; } catch (e) { out = { id: req.id, error: e }; }
      c.end(JSON.stringify(out) + "\n");
    });
  });
  return new Promise((r) => srv.listen(sock, () => r(srv)));
}

interface Scenario { cols?: number; panes?: World["panes"]; focused?: string; registry?: object; shared?: object[]; config?: string }
async function run(kind: "node" | "native", s: Scenario) {
  const dir = mkdtempSync(join(tmpdir(), `toggle-${kind}-`));
  const [home, state, config] = ["home", "state", "config"].map((d) => { mkdirSync(join(dir, d), { recursive: true }); return join(dir, d); });
  const sharedFile = join(home, ".local", "state", "herdr-panels", `${TAB}.json`);
  if (s.registry) writeFileSync(join(state, "panels.json"), JSON.stringify(s.registry, null, 2));
  if (s.shared) { mkdirSync(dirname(sharedFile), { recursive: true }); writeFileSync(sharedFile, JSON.stringify({ panels: s.shared }, null, 2)); }
  if (s.config) writeFileSync(join(config, "config.toml"), s.config);
  const seen: any[] = [];
  const sock = join(dir, "h.sock");
  const srv = await fakeHerdr(sock, world(s.cols ?? 130, s.panes), seen);
  const env = {
    PATH: process.env.PATH, HOME: home, HERDR_ENV: "1", HERDR_SOCKET_PATH: sock, HERDR_PLUGIN_ID: "journal",
    HERDR_PLUGIN_STATE_DIR: state, HERDR_PLUGIN_CONFIG_DIR: config, HERDR_TAB_ID: TAB,
    HERDR_PLUGIN_CONTEXT_JSON: JSON.stringify({ tab_id: TAB, focused_pane_id: s.focused ?? "w1:p1", workspace_cwd: "/code/acme" }),
  };
  // spawnSync would block the fake server in this process, so the child runs async
  const { spawn } = await import("node:child_process");
  const cmd = kind === "node" ? ["node", "--no-warnings", "journal.ts", "--toggle"]
    : [BIN, "--plugin", "journal", "--width", "42", "--width-range", "30:120", "--env-prev", "AUTO_JOURNAL_PREV_PANE", "--env-cwd", "AUTO_JOURNAL_CWD"];
  const child = spawn(cmd[0], cmd.slice(1), { cwd: join(plugins, "journal"), env, stdio: ["ignore", "pipe", "pipe"] });
  let err = "";
  child.stderr.on("data", (d) => { err += d; });
  const code: number = await new Promise((r) => child.on("close", r));
  srv.close();
  const read = (f: string) => (existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : undefined);
  const shared = read(sharedFile);
  for (const p of shared?.panels ?? []) if (p.opened !== "x") { assert.match(p.opened, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/); p.opened = "<now>"; }
  const logFile = join(state, "panel.log");
  const log = existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split("\n").map((l) => { assert.match(l, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z /); return l.slice(25); }) : [];
  // the lookups before the open are sent at once, so their order is free; everything that changes herdr is ordered
  const reads = seen.filter(([m]) => m === "pane.get" || m === "pane.layout").map((x) => JSON.stringify(x)).sort();
  const writes = seen.filter(([m]) => m !== "pane.get" && m !== "pane.layout");
  return { code, err: err.trim(), reads, writes, registry: read(join(state, "panels.json")), shared, log };
}

const skip = !existsSync(BIN) && "the binary isn't built: sh build.sh";
const same = async (s: Scenario) => {
  const [a, b] = [await run("node", s), await run("native", s)];
  assert.deepEqual(b, a);
  return b;
};
const methods = (r: { writes: any[] }) => r.writes.map(([m]) => m);

test("open: right of the rightmost pane, sized to the default width", { skip }, async () => {
  const r = await same({});
  assert.deepEqual(methods(r), ["plugin.pane.open", "layout.set_split_ratio"]);
  assert.deepEqual(r.writes[0][1], {
    plugin_id: "journal", entrypoint: "panel", placement: "split", direction: "right", target_pane_id: "w1:p1", focus: true,
    env: { AUTO_JOURNAL_CWD: "/code/acme", AUTO_JOURNAL_PREV_PANE: "w1:p1" },
  });
  assert.deepEqual(r.registry, { [TAB]: { pane: "w1:p20", prev: "w1:p1" } });
  assert.deepEqual(r.shared, { panels: [{ plugin: "journal", pane: "w1:p20", opened: "<now>" }] });
  assert.equal(r.code, 0);
});

test("open: the width comes from config.toml when it is in range", { skip }, async () => {
  const r = await same({ config: "icons = \"ascii\"\nwidth = 60 # wider\n" });
  assert.ok(Math.abs(r.writes[1][1].ratio - (0.5 + 5 / 130)) < 1e-9);
  await same({ config: "width = 500\n" });
  // a share of the tab: a third of 130 columns is 43
  const third = await same({ config: "width = \"33%\"\n" });
  assert.ok(Math.abs(third.writes[1][1].ratio - (0.5 + (65 - 43) / 130)) < 1e-9);
  await same({ config: "width = 60\nwidth = 50%\n" });
  await same({ cols: 60, config: "width = 33%\n" });
});

test("open: below another plugin's panel, without a resize; stale peers and registry entries are ignored", { skip }, async () => {
  const peer = { id: "w1:p9", rect: { x: 88, y: 0, width: 42, height: 46 } };
  const r = await same({
    panes: [peer], registry: { [TAB]: { pane: "w1:p7", prev: "w1:p1", pid: 1 } },
    shared: [{ plugin: "stacks", pane: "w1:p9", opened: "x" }, { plugin: "prs", pane: "w1:p8", opened: "x" }, { plugin: "journal", pane: "w1:p7", opened: "x" }],
  });
  assert.deepEqual(methods(r), ["plugin.pane.open"]);
  assert.equal(r.writes[0][1].direction, "down");
  assert.equal(r.writes[0][1].target_pane_id, "w1:p9");
});

test("open in a narrow tab: the panel is zoomed", { skip }, async () => {
  const r = await same({ cols: 60 });
  assert.deepEqual(methods(r), ["plugin.pane.open", "pane.zoom"]);
});

test("focus: panel open, focus elsewhere", { skip }, async () => {
  const panel = { id: "w1:p9", rect: { x: 88, y: 0, width: 42, height: 46 } };
  const r = await same({ panes: [panel], focused: "w1:p3", registry: { [TAB]: { pane: "w1:p9", prev: "w1:p1" }, "w2:t1": { pane: "w2:p4" } } });
  assert.deepEqual(methods(r), ["plugin.pane.focus"]);
  assert.deepEqual(r.registry, { [TAB]: { pane: "w1:p9", prev: "w1:p3" }, "w2:t1": { pane: "w2:p4" } });
});

test("close: panel focused, back to the pane the user came from", { skip }, async () => {
  const panel = { id: "w1:p9", rect: { x: 88, y: 0, width: 42, height: 46 } };
  const r = await same({
    panes: [panel], focused: "w1:p9", registry: { [TAB]: { pane: "w1:p9", prev: "w1:p1" } },
    shared: [{ plugin: "stacks", pane: "w1:p5", opened: "x" }, { plugin: "journal", pane: "w1:p9", opened: "x" }],
  });
  assert.deepEqual(r.writes, [["pane.focus", { pane_id: "w1:p1" }], ["plugin.pane.close", { pane_id: "w1:p9" }]]);
  assert.deepEqual(r.registry, {});
  assert.deepEqual(r.shared, { panels: [{ plugin: "stacks", pane: "w1:p5", opened: "x" }] });
});
