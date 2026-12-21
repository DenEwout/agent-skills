import assert from "node:assert/strict";
import { test } from "node:test";
import { strWidth } from "../text.ts";
import { firstPr, handleKey, hints, initialState, parseKeys, render, rowsOf, rowStatus, selectable, type State, stripAnsi } from "../view.ts";
import { SAMPLE_NOW, sampleCache, sampleReviews } from "./sample.ts";

const base = (): State => {
  const s = initialState({
    cache: sampleCache(), reviews: Object.fromEntries(sampleReviews().map((r) => [r.key, r])), pollerPid: 1,
    now: Date.parse(SAMPLE_NOW), agents: { "acme/billing-api#405": "idle" }, canBack: true,
  });
  return { ...s, sel: firstPr(s) };
};
const plain = (s: State, w = 42, h = 60) => render(s, w, h).lines.map((l) => stripAnsi(l));
const key = (s: State, k: string, cols?: number, rows?: number) => handleKey(s, parseKeys(k)[0], cols, rows);
const selectKey = (s: State, prKey: string) => ({ ...s, sel: rowsOf(s).filter(selectable).findIndex((r) => r.key === prKey) });

test("frame: header, rule, sections in order, footer; every line fits 34 to 60 columns", () => {
  for (const w of [34, 42, 60]) {
    const lines = plain(base(), w);
    assert.equal(lines.length, 60);
    for (const l of lines) assert.ok(strWidth(l) <= w, `too wide at ${w}: ${l}`);
    assert.match(lines[0], /PR reviews · acme/);
    // line 2 never wraps: the longest wording that fits
    assert.match(lines[1], w >= 60 ? /^ 7 need you · polled 2min ago · 37 calls\/h\s*$/ : /^ 7 need you · polled 2min ago\s*$/);
    assert.match(lines[2], /^─+$/);
    const text = lines.join("\n");
    assert.ok(text.indexOf("Review requests") < text.indexOf("Mentions") && text.indexOf("Mentions") < text.indexOf("My PRs"));
    assert.match(lines.at(-1)!, /\? keys$/);
  }
});

test("rows: three-column gutter, status markers, selection detail only on the selected row", () => {
  const lines = plain(base(), 60);
  assert.ok(lines.includes(" ▾ ⚑ Review requests  4 · 1 stale".padEnd(60)));
  assert.ok(lines.some((l) => l.startsWith("▌☐ billing-api#412  3h")), "selected first PR, marker in column 1, text in column 3");
  assert.ok(lines.some((l) => l.startsWith(" ◦ portal#88")), "queued");
  assert.ok(lines.some((l) => l.startsWith(" ✗ portal#90")), "failed");
  assert.ok(lines.some((l) => l.startsWith(" @ portal#91")), "mention");
  assert.ok(lines.some((l) => l.startsWith(" ▸ 1 older than 14d")), "stale folded");
  assert.ok(!lines.some((l) => l.includes("legacy-sync")), "stale rows hidden while folded");
  assert.ok(lines.some((l) => l.startsWith("▌  feature/ABC-412 → main")));
  assert.ok(!lines.some((l) => l.includes("feature/ABC-88")), "detail of unselected rows stays hidden");
});

test("status: ready with a report; a report older than new commits shows as re-review", () => {
  const s = base();
  assert.equal(rowStatus(s, "acme/billing-api#405").status, "ready");
  const r = s.reviews["acme/billing-api#405"];
  const old = { ...s, reviews: { ...s.reviews, [r.key]: { ...r, report: { ...r.report!, at: "2026-12-19T10:00:00Z" } } } };
  assert.equal(rowStatus(old, r.key).status, "new");
  assert.ok(plain(old).some((l) => l.startsWith(" ↻ billing-api#405")));
});

test("keys: s queues, S queues the section, q and ctrl+c close, Esc goes back, Tab jumps sections", () => {
  const s = base();
  assert.deepEqual(key(s, "s").effect, { type: "queue", keys: ["acme/billing-api#412"] });
  // queued portal#88 is skipped, failed portal#90 can be queued again, the stale one is left out
  assert.deepEqual(key(s, "S").effect, { type: "queue", keys: ["acme/billing-api#412", "acme/billing-api#405", "acme/portal#90"] });
  assert.deepEqual(key(s, "q").effect, { type: "close" });
  assert.deepEqual(key(s, "\x03").effect, { type: "close" });
  assert.deepEqual(key(s, "\x1b").effect, { type: "back" });
  assert.match(key(selectKey(s, "acme/portal#88"), "s").state.message!.text, /already queued/);
  // Tab: next section header, wrapping; shift+Tab: previous
  const heads = (x: State) => rowsOf(x).filter(selectable)[x.sel];
  let t2 = key(s, "\t").state;
  assert.equal(heads(t2).kind, "section");
  assert.equal(heads(t2).section, "mention");
  t2 = key(key(t2, "\t").state, "\t").state;
  assert.equal(heads(t2).section, "review", "wraps to the first section");
  assert.equal(heads(key(t2, "\x1b[Z").state).section, "mine");
  // outside a herdr panel there is nowhere to go back to: Esc does nothing and isn't offered
  const plainTerm = { ...s, canBack: false };
  assert.equal(key(plainTerm, "\x1b").effect, undefined);
  assert.ok(!hints(plainTerm, rowsOf(plainTerm).filter(selectable)[plainTerm.sel]).includes("esc"));
});

test("keys: Enter starts or focuses, a opens the report, o the PR, x asks once", () => {
  const s = base();
  assert.deepEqual(key(s, "\r").effect, { type: "enter", key: "acme/billing-api#412" });
  assert.match(key(s, "a").state.message!.text, /no report yet/);
  const ready = selectKey(s, "acme/billing-api#405");
  assert.deepEqual(key(ready, "a").effect, { type: "open", url: "https://claude.ai/artifacts/example", what: "report" });
  assert.deepEqual(key(ready, "o").effect, { type: "open", url: "https://bitbucket.org/acme/billing-api/pull-requests/405", what: "pr" });
  const ask = key(ready, "x");
  assert.equal(ask.effect, undefined);
  assert.match(ask.state.message!.text, /x again/);
  assert.deepEqual(handleKey(ask.state, { name: "char", ch: "x" }).effect, { type: "cleanup", key: "acme/billing-api#405" });
  assert.equal(handleKey(ask.state, { name: "char", ch: "j" }).state.confirm, undefined, "any other key cancels");
  assert.match(key(s, "x").state.message!.text, /no worktree/);
});

test("keys: Space folds the section, Enter on the stale row unfolds it", () => {
  const s = base();
  const folded = key(s, " ");
  assert.deepEqual(folded.effect, { type: "collapsed" });
  assert.ok(plain(folded.state).some((l) => l.includes("▸ ⚑ Review requests")));
  assert.ok(!plain(folded.state).some((l) => l.includes("billing-api#412")));
  const staleIdx = rowsOf(s).filter(selectable).findIndex((r) => r.kind === "stale");
  const open = key({ ...s, sel: staleIdx }, "\r").state;
  assert.ok(plain(open).some((l) => l.includes("legacy-sync#12")));
});

test("wide terminals: content stays in an 80-column block; ascii markers share one padded gutter", async () => {
  const lines = plain(base(), 200);
  for (const l of lines) assert.ok(strWidth(l) <= 80, l);
  const { ASCII, markerWidth } = await import("../text.ts");
  assert.equal(markerWidth(ASCII), 3);
  const ascii = plain({ ...base(), icons: ASCII });
  for (const l of ascii) assert.match(l, /^[\x20-\x7e]*$/, l);
  // bar, marker padded to 3, space: every row's text starts in column 5
  assert.ok(ascii.some((l) => l.startsWith("|[ ] billing-api#412 ")), ascii.join("\n"));
  assert.ok(ascii.some((l) => l.startsWith(" ok  billing-api#405")), ascii.join("\n"));
  assert.ok(ascii.some((l) => l.startsWith(" v   R Review requests")), ascii.join("\n"));
});

test("header: poller state at the end of line 2, shorter when narrow; a poll error in full in the body, red", () => {
  const dead = { ...base(), pollerPid: undefined };
  assert.match(plain(dead, 60)[1], /^ 7 need you · ✗ poller not running, r starts it/);
  assert.match(plain(dead, 42)[1], /^ 7 need you · ✗ poller off, r starts it/);
  assert.match(plain(dead, 24)[1], /^ 7 · ✗ poller off\s*$/, "the state outranks the longer count wording");
  const msg = "bkt has no token: set BKT_TOKEN or ~/.config/bkt/env";
  const err = { ...base(), cache: { ...sampleCache(), lastError: { at: SAMPLE_NOW, message: msg } } };
  const f = render(err, 42, 20);
  assert.match(f.lines[1], /\x1b\[31m.*poll failed/);
  const body = f.lines.slice(3, 6).map(stripAnsi).join(" ").replace(/\s+/g, " ");
  assert.ok(body.includes(msg), body);
  assert.match(f.lines[3], /\x1b\[31m/);
});

test("sizes: no line wider than the terminal and the title on line 1, over a grid down to 16x4", async () => {
  const { ASCII } = await import("../text.ts");
  const states = [
    base(), { ...base(), help: true }, { ...base(), pollerPid: undefined }, { ...base(), icons: ASCII },
    { ...base(), message: { text: "report: https://claude.ai/artifacts/a-rather-long-artifact-id-0123456789", link: "https://claude.ai/artifacts/a-rather-long-artifact-id-0123456789" } },
    { ...base(), cache: { ...sampleCache(), lastError: { at: SAMPLE_NOW, message: "bkt has no token: set BKT_TOKEN or ~/.config/bkt/env" } } },
  ];
  for (const w of [16, 20, 24, 28, 33, 34, 42, 60, 80, 120]) for (const h of [4, 5, 6, 7, 10, 12, 13, 20, 40]) for (const st of states) {
    const f = render(st, w, h);
    assert.equal(f.lines.length, h, `${w}x${h}`);
    const l = f.lines.map(stripAnsi);
    for (const x of l) assert.ok(strWidth(x) <= Math.min(w, 80), `${w}x${h}: "${x}"`);
    assert.match(l[0], /^ PR reviews/, `${w}x${h}`);
  }
});

test("demo notice over the size grid: lines fit, the notice is one line, nothing extra at 6 rows or fewer", async () => {
  const { DEMO_NOTE } = await import("../config.ts");
  const demo: State = { ...base(), message: { text: DEMO_NOTE[0], fit: DEMO_NOTE } };
  for (const w of [16, 20, 24, 28, 33, 34, 42, 60, 80, 120]) for (const h of [4, 5, 6, 7, 10, 12, 13, 20, 40]) {
    const f = render(demo, w, h);
    assert.equal(f.lines.length, h, `${w}x${h}`);
    const l = f.lines.map(stripAnsi);
    for (const x of l) assert.ok(strWidth(x) <= Math.min(w, 80), `${w}x${h}: "${x}"`);
    assert.match(l[0], /^ PR reviews/, `${w}x${h}`);
    const notes = l.filter((x) => /demo data/.test(x));
    if (h > 6) {
      // one line in the footer's place, the longest wording that fits, nothing wrapped onto another line
      assert.equal(notes.length, 1, `${w}x${h}: ${notes.join("|")}`);
      assert.match(l[h - 1], w > 37 ? /^ demo data, nothing reaches Bitbucket\s*$/ : /^ demo data\s*$/, `${w}x${h}: last line`);
      assert.ok(!l.some((x) => /^\s*(nothing reaches|Bitbucket)/.test(x)), `${w}x${h}: wrapped`);
    } else {
      assert.ok(!l.some((x) => /demo|Bitbucket/.test(x)), `${w}x${h}: nothing extra\n${l.join("\n")}`);
    }
  }
});

test("demo notice: the next key clears it and the normal key hints return", async () => {
  const { DEMO_NOTE } = await import("../config.ts");
  const demo: State = { ...base(), message: { text: DEMO_NOTE[0], fit: DEMO_NOTE } };
  assert.match(plain(demo, 42).at(-1)!, /^ demo data, nothing reaches Bitbucket/);
  const after = key(demo, "j").state;
  assert.equal(after.message, undefined);
  const last = plain(after, 42).at(-1)!;
  assert.match(last, /\? keys/);
  assert.doesNotMatch(last, /demo/);
});

test("short heights: one header line and no rule up to 12 rows, no footer up to 6, the full frame from 13", () => {
  for (const h of [4, 6, 7, 10, 12, 13, 20]) {
    const l = render(base(), 42, h).lines.map(stripAnsi);
    assert.equal(l.some((x) => /^─+$/.test(x)), h > 12, `${h}: rule\n${l.join("\n")}`);
    assert.match(l[0], h > 12 ? /^ PR reviews · acme\s*$/ : /^ PR reviews · 7 need you/, `${h}: header`);
    assert.equal(/\? keys/.test(l[h - 1]), h > 6, `${h}: footer\n${l.join("\n")}`);
  }
  // a message (a URL) still shows on a tiny screen, whole, wrapped
  const url = "https://bitbucket.org/acme/billing-api/pull-requests/412";
  const l = render({ ...base(), message: { text: `pr: ${url}`, link: url } }, 24, 6).lines.map(stripAnsi);
  assert.ok(l.join("").replace(/\s+/g, "").includes(url.replace(/\s+/g, "")), l.join("\n"));
});

test("narrow widths: shorter section and stale wording under 34 columns", () => {
  const wide = plain({ ...base(), staleOpen: false }, 42).join("\n");
  const narrow = plain({ ...base(), staleOpen: false }, 30).join("\n");
  assert.match(wide, /Review requests {2}4 · 1 stale/);
  assert.match(wide, /1 older than 14d/);
  assert.match(narrow, /Review requests {2}4\b/);
  assert.doesNotMatch(narrow, /stale/);
  assert.match(narrow, /1 older\s*$/m);
});

test("help scrolls with j k and the arrows on a short screen; any other key closes it", () => {
  let s: State = { ...base(), help: true };
  const first = stripAnsi(render(s, 30, 8).lines[2]);
  s = key(s, "j", 30, 8).state;
  s = key(s, "\x1b[B", 30, 8).state;
  assert.equal(s.help, true);
  assert.equal(s.helpScroll, 2);
  assert.notEqual(stripAnsi(render(s, 30, 8).lines[2]), first);
  s = key(s, "x", 30, 8).state;
  assert.equal(s.help, false);
  assert.equal(s.helpScroll, 0);
});

test("footer: hints in the fixed order, ? keys kept when narrow; open shows an OSC 8 link", () => {
  const s = selectKey(base(), "acme/billing-api#405");
  assert.equal(hints(s, rowsOf(s).filter(selectable)[s.sel]), "enter session  s queue  S all  a report  o open  x clean  space fold  r refresh  esc back  q close  ? keys");
  assert.match(plain(s, 34).at(-1)!, /\? keys/);
  const f = render({ ...s, message: { text: "report: https://claude.ai/x", link: "https://claude.ai/x" } }, 42, 20);
  assert.match(f.lines.at(-1)!, /\x1b\]8;;https:\/\/claude\.ai\/x\x1b\\/);
  assert.deepEqual(f.linkAt, [19, 1]);
});
