// The pure view (view.ts) on the fixture state document, and --snapshot as a real program.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { StacksState } from "../app.ts";
import { ASCII, NERD, strWidth } from "../text.ts";
import { buildRows, clampSel, handleKey, initialView, type Key, parseKeys, render, scrollToSelection, selectable, stripAnsi, type View } from "../view.ts";
import { c, pane, rec, world } from "./world.ts";
import { appendUsage, statePaths } from "../format.ts";
import { refreshCache } from "../docker.ts";

const HERE = import.meta.dirname;
const FIX: StacksState = JSON.parse(readFileSync(join(HERE, "fixtures", "state.json"), "utf8"));
const doc = (): StacksState => structuredClone(FIX);
const plain = (v: View, cols = 42, rows = 30) => render(v, cols, rows).map((l) => stripAnsi(l).replace(/\u00a0/g, " ").trimEnd());
const ch = (c: string): Key => ({ name: "char", ch: c });
function press(v: View, ...keys: (Key | string)[]) {
  let effect;
  for (const k of keys) { const r = handleKey(v, typeof k === "string" ? ch(k) : k); v = r.view; effect = r.effect; }
  return { v, effect };
}

test("opens with the first orphan selected; header carries the number that matters", () => {
  const v = initialView(doc());
  assert.equal(v.sel, "item:invoicing-e2e");
  const f = plain(v);
  assert.equal(f[0], " stacks  5 running  19.1G");
  assert.match(f[1], /^─+$/);
  assert.equal(f[2], " ▾ ◆ orphans  2  5.5G");
  assert.equal(f[3], "▌◆ invoicing-e2e  4.1G  2h");
  assert.ok(f.includes("▌  • invoicing-e2e-run  gone"), "users of the selected row");
  assert.ok(!f.some((l) => l.includes("perf-final")), "detail only for the selected row");
  assert.ok(f.includes(" ▸ ✓ kept  1  1.7G"), "folded by default");
  assert.ok(f.includes(" ▸ ◌ unattributed  1  311M"));
  assert.ok(f.includes(" ▸ ○ stopped  1"));
  assert.equal(f.at(-1), " s stop  d down  x keep  S X all  ? keys");
});

test("wide panels: the rule and the selection block reach the right edge", () => {
  for (const cols of [120, 160]) {
    const l = render(initialView(doc()), cols, 40).map((x) => stripAnsi(x).replace(/\u00a0/g, " "));
    assert.ok(l.includes("─".repeat(cols)), `${cols}: the rule spans the panel`);
    const sel = l.filter((x) => x.startsWith("▌"));
    assert.ok(sel.length && sel.every((x) => strWidth(x) === cols), `${cols}: ${sel.join("\n")}`);
  }
});

test("every frame fits: exact height, no line wider than the panel, for 34 to 160 columns and all icon sets", () => {
  for (const icons of [undefined, NERD, ASCII]) for (const cols of [34, 42, 60, 80, 120, 160]) for (const rows of [6, 20, 40]) {
    let v = initialView(doc(), icons ? { icons } : {});
    for (const k of ["", "j", "j", "j", " ", "G"]) v = k ? handleKey(v, ch(k), cols, rows).view : v;
    const f = render(v, cols, rows);
    assert.equal(f.length, rows, `${cols}x${rows}`);
    for (const l of f) assert.ok(strWidth(stripAnsi(l)) <= cols, `${cols}: "${stripAnsi(l)}"`);
  }
});

test("enter: goes to the live user's pane, says why not on an orphan", () => {
  let { v, effect } = press(initialView(doc()), { name: "enter" });
  assert.equal(effect, undefined);
  assert.equal(v.message?.text, "no live user: s stop, d down, x keep");
  v = { ...v, sel: "item:billing-perf" };
  ({ effect } = press(v, { name: "enter" }));
  assert.deepEqual(effect, { type: "focus", pane: "w16:p3" });
});

test("s stops at once, d asks once, x keeps; S asks, X doesn't", () => {
  const v = initialView(doc());
  assert.deepEqual(press(v, "s").effect, { type: "act", action: "stop", ids: ["invoicing-e2e"] });
  let r = press(v, "d");
  assert.equal(r.effect, undefined);
  assert.equal(plain(r.v).at(-1), " down invoicing-e2e? y confirms");
  assert.deepEqual(press(r.v, "y").effect, { type: "act", action: "down", ids: ["invoicing-e2e"] });
  r = press(r.v, "n");
  assert.deepEqual([r.effect, r.v.message?.text], [undefined, "cancelled"]);
  assert.deepEqual(press(v, "x").effect, { type: "act", action: "keep", ids: ["invoicing-e2e"] });
  r = press(v, "S");
  assert.equal(r.v.confirm?.text, "stop 2 orphans? y confirms");
  assert.deepEqual(press(r.v, "y").effect, { type: "act", action: "stop", ids: ["invoicing-e2e", "doubledxmlid"] });
  assert.deepEqual(press(v, "X").effect, { type: "act", action: "keep", ids: ["invoicing-e2e", "doubledxmlid"] });
});

test("a failed stop shows its error on the selected row; a running one shows ⟳ and takes no action", () => {
  let v = press(initialView(doc()), "j").v;
  assert.equal(v.sel, "item:doubledxmlid");
  const f = plain(v);
  assert.ok(f.includes("▌✗ doubledxmlid  1.4G  1h30"));
  assert.ok(f.includes("▌  stop failed: cannot stop container:"));
  const d = doc();
  const it = d.sections[0].items[0];
  it.job = { action: "stop", status: "running", started: "2026-12-20T21:39:00Z" };
  it.actions = [];
  v = initialView(d);
  assert.ok(plain(v).includes("▌⟳ invoicing-e2e  4.1G  2h"));
  assert.ok(plain(v).includes("▌  stopping"));
  assert.equal(press(v, "s").v.message?.text, "stopping already");
  assert.equal(plain(v, 60).at(-1), " S X all  space fold  r refresh  q close  ? keys", "no s, d, x while it runs");
});

test("stopped stacks: shown when unfolded, dimmed, never acted on", () => {
  let v = press(initialView(doc()), "G").v;
  assert.equal(v.sel, "section:stopped");
  v = press(v, " ", "j").v;
  assert.equal(v.sel, "item:customer");
  assert.ok(plain(v).includes("▌○ customer  14 stopped"));
  for (const k of ["s", "d"]) assert.equal(press(v, k).v.message?.text, "stopped: left as it is");
  assert.equal(press(v, { name: "enter" }).v.message?.text, "no recorded user");
});

test("space folds the section you're in and keeps the selection on its header", () => {
  const r = press(initialView(doc()), " ");
  assert.deepEqual([r.v.sel, r.v.folds, r.effect], ["section:orphans", { orphans: true }, { type: "folds" }]);
  assert.ok(plain(r.v).includes("▌▸ ◆ orphans  2  5.5G"));
});

test("esc goes back only where the host can; q and ctrl+c close", () => {
  assert.equal(press(initialView(doc()), { name: "escape" }).effect, undefined);
  assert.deepEqual(press(initialView(doc(), { canBack: true }), { name: "escape" }).effect, { type: "back" });
  assert.deepEqual(press(initialView(doc()), "q").effect, { type: "close" });
  assert.deepEqual(press(initialView(doc()), { name: "ctrl-c" }).effect, { type: "close" });
  assert.ok(plain(initialView(doc(), { canBack: true }), 80).at(-1)!.includes("esc back"));
});

test("header line 2: old docker figures show their age, errors show in red", () => {
  const d = doc();
  d.docker = { ...d.docker, age_s: 11, stale: false, refreshing: true };
  assert.match(plain(initialView(d))[1], /^─+$/, "a cache that refreshes itself shows no age");
  d.docker = { ...d.docker, age_s: 150, stale: true, refreshing: true };
  assert.equal(plain(initialView(d))[1], " docker 3min ago · reading");
  d.errors = ["docker isn't reachable at /var/run/docker.sock"];
  assert.equal(plain(initialView(d))[1], " docker isn't reachable at", "fewer words when the whole does not fit");
  assert.equal(plain(initialView(d), 60)[1], " docker isn't reachable at /var/run/docker.sock");
  assert.match(render(initialView(d), 60, 20)[1], /\x1b\[31m/);
  assert.match(render(initialView(d), 60, 10)[0], /\x1b\[31m✗/, "short screen: a red mark on the one header line");
});

test("nothing yet: says it is reading docker; nothing at all: says so", () => {
  const d = doc();
  for (const s of d.sections) { s.items = []; s.count = 0; }
  d.docker = { refreshed_at: null, age_s: null, stale: true, refreshing: true };
  assert.equal(plain(initialView(d))[2], "   reading docker…", "at the text column");
  d.docker = { refreshed_at: "2026-12-20T21:39:57Z", age_s: 3, stale: false, refreshing: false };
  assert.equal(plain(initialView(d))[2], "   no compose stacks on this machine");
});

test("a reload keeps the selection on the same stack, or its section when it moved out of sight", () => {
  const v = press(initialView(doc()), "j").v; // doubledxmlid
  const d = doc();
  d.sections[0].items = d.sections[0].items.filter((i) => i.id !== "doubledxmlid");
  const moved = { ...FIX.sections[0].items[1], section: "stopped" as const };
  d.sections[4].items.push(moved);
  const r = initialView(d, { sel: v.sel });
  assert.equal(r.sel, "section:stopped", "folded section: its header");
});

test("parseKeys: arrows, page keys, enter, a lone escape", () => {
  assert.deepEqual(parseKeys("j\x1b[A\x1b[6~\r\x1b").map((k) => k.name === "char" ? k.ch : k.name), ["j", "up", "pagedown", "enter", "escape"]);
});

test("--snapshot: the fixture, and the live state from a fake machine", async (t) => {
  let r = spawnSync("node", [join(HERE, "..", "stacks.ts"), "--snapshot", "--fixture", "--width", "42", "--height", "12"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.split("\n")[0], " stacks  5 running  19.1G");
  const w = await world([c("orph", 1), c("used", 1)]);
  t.after(() => w.close());
  appendUsage(statePaths(w.env).usage, [rec("orph", "w1:p1"), rec("used", "w1:p2")] as never);
  w.panes([pane("w1:p2")]);
  await refreshCache(w.env);
  // spawnSync blocks the fake docker server in this process, but the cache is fresh, so docker isn't asked
  r = spawnSync("node", [join(HERE, "..", "stacks.ts"), "--snapshot", "--width", "40", "--height", "16"], { encoding: "utf8", env: w.env });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stdout.split("\n").slice(0, 4), [" stacks  2 running  1.0G", "────────────────────────────────────────", " ▾ ◆ orphans  1  512M", "▌◆ orph  512M  2h"]);
  r = spawnSync("node", [join(HERE, "..", "stacks.ts"), "--frobnicate"], { encoding: "utf8", env: w.env });
  assert.equal(r.status, 2);
});

test("rows: selectable rows are section headers and stacks", () => {
  const v = initialView(doc());
  assert.deepEqual(buildRows(v).filter(selectable).map((r) => r.key).slice(0, 4), ["section:orphans", "item:invoicing-e2e", "item:doubledxmlid", "section:in-use"]);
});

// ── sizes (herdr-plugins/UI.md, Sizes) ──────────────────────────────────────────────────────────
test("short heights: one header line and no rule up to 12 rows, no footer up to 6, the full frame from 13", () => {
  for (const h of [4, 5, 6, 7, 8, 10, 12, 13, 20]) for (const v of [initialView(doc()), initialView(doc(), { help: true }), { ...initialView(doc()), confirm: { action: "down" as const, ids: ["invoicing-e2e"], text: "" } }]) {
    const l = render(v, 42, h).map(stripAnsi);
    assert.equal(l.length, h, `${h}`);
    assert.match(l[0], /^ stacks/, `${h}: title on line 1`);
    assert.equal(l.some((x) => /^─+$/.test(x)), h > 12, `${h}: rule\n${l.join("\n")}`);
    const footer = /\? keys|any key back|y confirms|\? y/.test(l[h - 1]);
    assert.equal(footer, h > 6, `${h}: footer\n${l.join("\n")}`);
  }
  // no blank separators between sections on a short screen
  const body = render(initialView(doc(), { sel: "section:in-use" }), 42, 12).map(stripAnsi).slice(1, -1);
  const used = body.slice(0, body.findLastIndex((x) => x.trim()) + 1);
  assert.ok(used.length > 5 && !used.some((x) => !x.trim()), used.join("\n"));
  assert.ok(plain(initialView(doc(), { sel: "section:in-use" }), 42, 20).slice(1, -1).some((x) => !x.trim()), "tall screens keep them");
});

test("narrow widths: header, placeholder, confirm and hints never wrap; help puts the key above its text", () => {
  const d = doc();
  assert.equal(plain(initialView(d), 30)[0], " stacks  5 running  19.1G");
  assert.equal(plain(initialView(d), 20)[0], " stacks  5 · 19.1G");
  assert.equal(plain(initialView(d), 16)[0], " stacks  19.1G");
  const empty = doc();
  for (const s of empty.sections) { s.items = []; s.count = 0; }
  assert.equal(plain(initialView(empty), 20)[2], "   no compose stacks");
  assert.equal(plain(initialView(empty), 16)[2], "   no stacks");
  const v = { ...initialView(d), confirm: { action: "down" as const, ids: ["invoicing-e2e"], text: "" } };
  assert.equal(stripAnsi(render(v, 30, 20)[19]), " down invoicing-e2e? y");
  assert.equal(stripAnsi(render(v, 18, 20)[19]), " down? y confirms");
  const help = render(initialView(d, { help: true }), 30, 20).map(stripAnsi);
  assert.deepEqual(help.slice(2, 4), [" esc", "   back to the pane you came"]);
});

test("help scrolls with j k and the arrows on a short screen; any other key closes it", () => {
  let v = initialView(doc(), { help: true });
  const first = stripAnsi(render(v, 30, 8)[1]);
  v = handleKey(v, { name: "char", ch: "j" }, 30, 8).view;
  v = handleKey(v, { name: "down" }, 30, 8).view;
  assert.deepEqual([v.help, v.helpScroll], [true, 2]);
  assert.notEqual(stripAnsi(render(v, 30, 8)[1]), first);
  assert.match(stripAnsi(render(v, 30, 8)[6]), /more$/, "says how much is left");
  for (let k = 0; k < 100; k++) v = handleKey(v, { name: "pagedown" }, 30, 8).view;
  assert.ok(!/more$/.test(stripAnsi(render(v, 30, 8)[6])), "stops at the end");
  v = handleKey(v, { name: "char", ch: "x" }, 30, 8).view;
  assert.deepEqual([v.help, v.helpScroll], [false, 0]);
});

test("no line is wider than the screen, down to 16x4, in every state", () => {
  const d = doc();
  const errDoc = { ...doc(), errors: ["docker isn't reachable at /var/run/docker.sock"], docker: { ...d.docker, stale: true, age_s: 400 } };
  const empty = doc();
  for (const s of empty.sections) { s.items = []; s.count = 0; }
  const views = [
    initialView(d), initialView(d, { help: true }), initialView(errDoc), initialView(empty), initialView(d, { icons: NERD }), initialView(d, { icons: ASCII }),
    { ...initialView(d), confirm: { action: "stop" as const, ids: ["invoicing-e2e", "doubledxmlid"], text: "" } },
    { ...initialView(d), message: { text: "that stack is gone, and this message is long enough to clip", error: true } },
    ...["item:invoicing-e2e", "item:doubledxmlid", "item:billing-perf", "section:stopped"].map((sel) => initialView(d, { sel, folds: { kept: false, unattributed: false, stopped: false } })),
  ];
  for (const w of [16, 18, 20, 24, 28, 33, 34, 40, 42, 60, 80, 120, 160]) for (const h of [4, 5, 6, 7, 9, 12, 13, 20, 40]) for (const v0 of views) {
    const v = scrollToSelection(v0, w, h);
    const l = render(v, w, h).map(stripAnsi);
    assert.equal(l.length, h, `${w}x${h}`);
    assert.match(l[0], /^ stacks/, `${w}x${h}: title`);
    for (const x of l) assert.ok(strWidth(x) <= w, `${w}x${h}: "${x}"`);
    // the selected row stays in view
    if (!v.help && v.sel.startsWith("item:")) assert.ok(l.some((x) => x.startsWith(stripAnsi(v.icons.bar))), `${w}x${h} ${v.sel}: selection out of view\n${l.join("\n")}`);
  }
});

test("a view opened before docker answered selects the first orphan once the stacks arrive", () => {
  const empty = doc();
  for (const s of empty.sections) { s.items = []; s.count = 0; }
  const v = initialView(empty);
  assert.equal(v.sel, "");
  assert.equal(clampSel({ ...v, doc: doc() }).sel, "item:invoicing-e2e");
});
