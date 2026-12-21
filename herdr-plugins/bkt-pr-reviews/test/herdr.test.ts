// Copied from herdr-plugins/journal/test/herdr.test.ts with herdr.ts; keep the two in sync.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { call, decide, fitsBeside, tabWidth, type Layout, panelSplit, pickTarget, ratioFor, readRegistry, splitPath, updateRegistry } from "../herdr.ts";

const rect = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });

test("pickTarget: rightmost pane, tallest when the right column is stacked", () => {
  const l: Layout = { panes: [
    { pane_id: "w:p1", rect: rect(0, 0, 80, 40) },
    { pane_id: "w:p2", rect: rect(80, 0, 80, 15) },
    { pane_id: "w:p3", rect: rect(80, 15, 80, 25) },
  ], splits: [] };
  assert.equal(pickTarget(l), "w:p3");
  assert.equal(pickTarget({ panes: [{ pane_id: "a", rect: rect(0, 0, 100, 40) }], splits: [] }), "a");
});

test("panelSplit, splitPath and ratioFor size the panel", () => {
  const l: Layout = {
    panes: [{ pane_id: "w:p1", rect: rect(0, 0, 80, 40) }, { pane_id: "w:p2", rect: rect(80, 0, 40, 40) }, { pane_id: "w:p9", rect: rect(120, 0, 40, 40) }],
    splits: [
      { id: "split_0_root", direction: "right", ratio: 0.5, rect: rect(0, 0, 160, 40) },
      { id: "split_1_1", direction: "right", ratio: 0.5, rect: rect(80, 0, 80, 40) },
    ],
  };
  const s = panelSplit(l, "w:p9")!;
  assert.equal(s.id, "split_1_1");
  assert.deepEqual(splitPath(s.id), [true]);
  assert.deepEqual(splitPath("split_0_root"), []);
  assert.deepEqual(splitPath("split_4_101"), [true, false, true]);
  assert.ok(Math.abs(ratioFor(s, 40, 30) - 0.625) < 1e-9);
});

test("toggle decision: open, focus, close; stale panes reopen", () => {
  const reg = { "w:t1": { pane: "w:p9", prev: "w:p1" } };
  assert.deepEqual(decide({}, "w:t1", "w:p1", false), { do: "open" });
  assert.deepEqual(decide(reg, "w:t1", "w:p1", true), { do: "focus", pane: "w:p9" });
  assert.deepEqual(decide(reg, "w:t1", "w:p9", true), { do: "close", pane: "w:p9", prev: "w:p1" });
  assert.deepEqual(decide(reg, "w:t1", "w:p9", false), { do: "open" });
  assert.deepEqual(decide(reg, "w:t2", "w:p1", true), { do: "open" });
});

test("registry updates merge per tab", () => {
  const f = join(mkdtempSync(join(tmpdir(), "aj-reg-")), "x", "panels.json");
  updateRegistry(f, (r) => { r.t1 = { pane: "p1" }; });
  updateRegistry(f, (r) => { r.t2 = { pane: "p2", pid: 5 }; });
  updateRegistry(f, (r) => { delete r.t1; });
  assert.deepEqual(readRegistry(f), { t2: { pane: "p2", pid: 5 } });
});

test("call speaks newline-delimited JSON and maps errors", async () => {
  const sock = join(mkdtempSync(join(tmpdir(), "aj-sock-")), "s.sock");
  const seen: any[] = [];
  const srv = createServer((c) => c.on("data", (d) => {
    const req = JSON.parse(d.toString().trim());
    seen.push(req);
    c.write(JSON.stringify(req.method === "pane.get"
      ? { id: req.id, error: { code: "pane_not_found", message: "pane w:p9 not found" } }
      : { id: req.id, result: { ok: req.params } }) + "\n");
  }));
  await new Promise<void>((r) => srv.listen(sock, r));
  assert.deepEqual(await call("pane.focus", { pane_id: "w:p1" }, sock), { ok: { pane_id: "w:p1" } });
  await assert.rejects(call("pane.get", { pane_id: "w:p9" }, sock), (e: any) => e.code === "pane_not_found");
  assert.equal(seen[0].method, "pane.focus");
  srv.close();
  await assert.rejects(call("pane.get", {}, ""), (e: any) => e.code === "no_socket");
});

test("shared registry: one file per tab, entries replaced per plugin; peers split down from the bottom one", async () => {
  const { peerTarget, readShared, sharedPath, writeShared } = await import("../herdr.ts");
  const home = mkdtempSync(join(tmpdir(), "aj-shared-"));
  const f = sharedPath("w1:t1", home);
  assert.equal(f, join(home, ".local", "state", "herdr-panels", "w1:t1.json"));
  writeShared(f, (p) => [...p, { plugin: "prs", pane: "w1:p4", opened: "x" }]);
  writeShared(f, (p) => [...p.filter((x) => x.plugin !== "journal"), { plugin: "journal", pane: "w1:p5", opened: "y" }]);
  writeShared(f, (p) => [...p.filter((x) => x.plugin !== "journal"), { plugin: "journal", pane: "w1:p6", opened: "z" }]);
  assert.deepEqual(readShared(f).map((p) => `${p.plugin}=${p.pane}`), ["prs=w1:p4", "journal=w1:p6"]);
  const l: Layout = { panes: [
    { pane_id: "w1:p1", rect: rect(0, 0, 100, 40) },
    { pane_id: "w1:p4", rect: rect(100, 0, 42, 20) },
    { pane_id: "w1:p7", rect: rect(100, 20, 42, 20) },
  ], splits: [] };
  assert.equal(peerTarget(l, ["w1:p4", "w1:p7"]), "w1:p7");
  assert.equal(peerTarget(l, []), undefined);
});

test("fitsBeside: a side panel needs its width plus 40 columns for the rest; narrower tabs get it zoomed", () => {
  const pane = (x: number, width: number) => ({ pane_id: `p${x}`, rect: { x, y: 0, width, height: 20 } });
  const phone: Layout = { panes: [pane(0, 48)], splits: [] };
  assert.equal(tabWidth(phone), 48);
  assert.equal(fitsBeside(phone, 42), false);
  assert.equal(fitsBeside({ panes: [pane(0, 60), pane(60, 60)], splits: [] }, 42), true);
  assert.equal(fitsBeside({ panes: [pane(0, 41), pane(41, 40)], splits: [] }, 42), false);
  // the tab's area wins over the pane extents when herdr reports it
  assert.equal(fitsBeside({ area: { x: 0, y: 0, width: 200, height: 50 }, panes: [pane(0, 48)], splits: [] }, 42), true);
});
