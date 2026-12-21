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
    assert.match(lines[2], /^ ✗ 1 failed  ◦ 1 queued/, "what the sessions are doing, most urgent first");
    assert.match(lines[3], /^─+$/);
    const text = lines.join("\n");
    assert.ok(text.indexOf("Review requests") < text.indexOf("Mentions") && text.indexOf("Mentions") < text.indexOf("My PRs"));
    assert.match(lines.at(-1)!, /\? keys$/);
  }
});

test("rows: three-column gutter, status markers, selection detail only on the selected row", () => {
  const lines = plain(base(), 60);
  assert.ok(lines.includes(" ▾ ⚑ Review requests  4 · 1 stale ".padEnd(60, "─")), "the section title runs into a rule up to the edge");
  assert.ok(lines.some((l) => l.startsWith("▌☐ billing-api#412 ")), "selected first PR, marker in column 1, text in column 3");
  assert.ok(lines.some((l) => /^ ◦ portal#88 +queued( \d+\w+)?$/.test(l)), "the status sits at the right edge of the first line");
  const prLines = lines.map((l, i) => [l, i] as const).filter(([l]) => /^.. \S+#\d+/.test(l)).map(([, i]) => i);
  assert.ok(prLines.slice(1).every((i) => /^ +┄+$/.test(lines[i - 1]) || /Review|Mentions|My PRs/.test(lines[i - 1])), "a divider between PRs on a tall screen");
  assert.ok(lines.some((l) => l.includes("https://bitbucket.org/acme/billing-api/pull-requests/412")), "the PR's address is on the row");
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
  assert.deepEqual(key(ready, "\r").effect, { type: "open", url: "https://claude.ai/artifacts/example", what: "report" }, "Enter on a ready review opens its report");
  assert.deepEqual(key(ready, "e").effect, { type: "enter", key: "acme/billing-api#405" }, "e still goes to the session");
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

test("wide terminals: content reaches the right edge; ascii markers share one padded gutter", async () => {
  for (const w of [120, 160]) {
    const lines = plain(base(), w);
    for (const l of lines) assert.ok(strWidth(l) <= w, `${w}: ${l}`);
    assert.equal(lines[3], "─".repeat(w), "the header rule spans the pane");
    assert.ok(lines.includes(" ▾ ⚑ Review requests  4 · 1 stale ".padEnd(w, "─")), "the section rule runs to the edge");
    assert.equal(strWidth(lines.find((l) => l.startsWith("▌☐ billing-api#412 "))!), w, "the selection block is as wide as the pane");
    assert.ok(lines.some((l) => strWidth(l) === w && /^ ◦ portal#88 .*queued( \d+\w+)?$/.test(l)), "the status sits at the pane's right edge");
    // columns: the title starts at the same column on every PR's first line, the who-line sits under the name
    const first = lines.filter((l) => /^.[☐◦✗✓↻@] \S+#\d+ {2,}\S/.test(l));
    assert.ok(first.length >= 3, "name and title share a line");
    const reviewRows = first.filter((l) => /billing-api#412|portal#88|portal#90/.test(l));
    assert.equal(new Set(reviewRows.map((l) => l.search(/(?<=#\d+ +)\S/))).size, 1, "titles of one section line up");
    assert.ok(lines.some((l) => /^ {3}\S.* {2,}https:\/\/claude\.ai\/artifacts\/example$/.test(l) && strWidth(l) === w), "the report's address ends at the edge of the who-line");
  }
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
  const body = f.lines.slice(4, 7).map(stripAnsi).join(" ").replace(/\s+/g, " ");
  assert.ok(body.includes(msg), body);
  assert.match(f.lines[4], /\x1b\[31m/);
});

test("status feedback: a colour per status, a spinner and seconds while running, never red before the host answered", () => {
  const key = Object.keys(sampleCache().prs)[0];
  const rev = (r: object) => ({ key, mode: "review", phase: "started", queuedAt: new Date(Date.parse(SAMPLE_NOW) - 50_000).toISOString(), startedAt: new Date(Date.parse(SAMPLE_NOW) - 42_000).toISOString(),
    session: { host: "herdr", name: "pr-x-1" }, promptSent: true, ...r }) as any;
  const frame = (reviews: object, agents: object, tick = 0) => render({ ...base(), reviews, agents, tick, sel: 0 } as any, 60, 60).lines; // sel 0: the section header, so the PR row isn't selected
  const row = (ls: string[], re: RegExp) => ls.find((l) => re.test(stripAnsi(l)))!;
  // the host hasn't been asked yet: the review counts as running, not as failed
  const fresh = frame({ [key]: rev({}) }, {});
  assert.ok(!fresh.some((l) => /session closed/.test(stripAnsi(l))));
  assert.match(stripAnsi(fresh[2]), /^ ⠋ 1 running/);
  // running: spinner marker that moves with the tick, elapsed seconds, in the accent colour
  const run = frame({ [key]: rev({}) }, { [key]: "working" });
  assert.match(stripAnsi(row(run, /running 42s/)), /^ ⠋ billing-api#412 +running 42s$/);
  assert.ok(run.some((l) => stripAnsi(l).trim() === "reviewing"));
  assert.match(row(run, /running 42s/), /\x1b\[36[;0-9]*mrunning/);
  assert.ok(run.some((l) => /^ ⠋ /.test(stripAnsi(l).slice(0, 4))) && frame({ [key]: rev({}) }, { [key]: "working" }, 3).some((l) => stripAnsi(l).startsWith(" ⠸ ")));
  assert.ok(frame({ [key]: rev({ promptSent: false }) }, { [key]: "idle" }).some((l) => stripAnsi(l).trim() === "waiting for claude to take the prompt"));
  // ready is green and says what came out; a session that is really gone without a report is red
  const ready = frame({ [key]: rev({ report: { status: "ready", at: SAMPLE_NOW, message: "3 findings, nothing posted" } }) }, { [key]: "idle" });
  assert.match(row(ready, /#\d+ +ready/), /\x1b\[32[;0-9]*mready/);
  assert.ok(ready.some((l) => stripAnsi(l).trim() === "3 findings, nothing posted"));
  // the report's address is on the row as a real link, selected or not
  const withUrl = { [key]: rev({ report: { status: "ready", at: SAMPLE_NOW, message: "3 findings, nothing posted", artifact: "https://claude.ai/artifact/abc" } }) };
  assert.ok(row(frame(withUrl, { [key]: "idle" }), /artifact\/abc/).includes("\x1b]8;;https://claude.ai/artifact/abc\x1b\\"));
  // the selected row is one inverse block without colours inside it
  const selRow = render(selectKey({ ...base(), reviews: withUrl, agents: { [key]: "idle" } } as any, key), 60, 60).lines.filter((l) => /3 findings|artifact\/abc/.test(stripAnsi(l)));
  assert.equal(selRow.length, 2);
  for (const l of selRow) assert.ok(!/\x1b\[[0-9;]*3[0-9];?[0-9;]*7m/.test(l) && /\x1b\[(4;)?7m/.test(l), JSON.stringify(l));
  assert.match(row(frame({ [key]: rev({}) }, { [key]: undefined }), /session closed before it reported/), /\x1b\[31[;0-9]*m/);
});

test("sizes: no line wider than the terminal and the title on line 1, over a grid down to 16x4", async () => {
  const { ASCII } = await import("../text.ts");
  const states = [
    base(), { ...base(), help: true }, { ...base(), pollerPid: undefined }, { ...base(), icons: ASCII },
    { ...base(), message: { text: "report: https://claude.ai/artifacts/a-rather-long-artifact-id-0123456789", link: "https://claude.ai/artifacts/a-rather-long-artifact-id-0123456789" } },
    { ...base(), cache: { ...sampleCache(), lastError: { at: SAMPLE_NOW, message: "bkt has no token: set BKT_TOKEN or ~/.config/bkt/env" } } },
  ];
  for (const w of [16, 20, 24, 28, 33, 34, 42, 60, 80, 120, 160]) for (const h of [4, 5, 6, 7, 10, 12, 13, 20, 40]) for (const st of states) {
    const f = render(st, w, h);
    assert.equal(f.lines.length, h, `${w}x${h}`);
    const l = f.lines.map(stripAnsi);
    for (const x of l) assert.ok(strWidth(x) <= w, `${w}x${h}: "${x}"`);
    assert.match(l[0], /^ PR reviews/, `${w}x${h}`);
  }
});

test("demo notice over the size grid: lines fit, the notice is one line, nothing extra at 6 rows or fewer", async () => {
  const { DEMO_NOTE } = await import("../config.ts");
  const demo: State = { ...base(), message: { text: DEMO_NOTE[0], fit: DEMO_NOTE } };
  for (const w of [16, 20, 24, 28, 33, 34, 42, 60, 80, 120, 160]) for (const h of [4, 5, 6, 7, 10, 12, 13, 20, 40]) {
    const f = render(demo, w, h);
    assert.equal(f.lines.length, h, `${w}x${h}`);
    const l = f.lines.map(stripAnsi);
    for (const x of l) assert.ok(strWidth(x) <= w, `${w}x${h}: "${x}"`);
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
  assert.equal(hints(s, rowsOf(s).filter(selectable)[s.sel]), "enter report  e session  s queue  S all  o open  x clean  space fold  r refresh  esc back  q close  ? keys");
  assert.match(plain(s, 34).at(-1)!, /\? keys/);
  const f = render({ ...s, message: { text: "report: https://claude.ai/x", link: "https://claude.ai/x" } }, 42, 20);
  assert.match(f.lines.at(-1)!, /\x1b\]8;;https:\/\/claude\.ai\/x\x1b\\/);
  assert.deepEqual(f.linkAt, [19, 1]);
});
