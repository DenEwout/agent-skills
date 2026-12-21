import { test } from "node:test";
import assert from "node:assert/strict";
import { charWidth, clip, parseConfig, strWidth, wrap, wrapRanges } from "../text.ts";

test("display width: wide CJK and emoji count 2, combining marks 0, box drawing 1", () => {
  assert.equal(strWidth("abc"), 3);
  assert.equal(strWidth("日本"), 4);
  assert.equal(strWidth("✅ ok"), 5);
  assert.equal(strWidth("e\u0301"), 1);
  assert.equal(strWidth("▾◷☐░─"), 5);
  assert.equal(charWidth("\uf017"), 1);
  assert.equal(clip("日本語", 5), "日本");
});

test("wrap breaks at spaces, honours wide glyphs, splits long words, keeps everything", () => {
  assert.deepEqual(wrap("aaa bbb ccc", 7), ["aaa bbb", "ccc"]);
  assert.deepEqual(wrap("- one two three four", 10, 2), ["- one two", "  three", "  four"]);
  assert.deepEqual(wrap("日本語日本語", 5), ["日本", "語日", "本語"]);
  assert.deepEqual(wrap("abcdefghij", 4), ["abcd", "efgh", "ij"]);
  const text = "the quick brown fox jumps over the lazy dog";
  for (const w of [5, 9, 13]) {
    assert.equal(wrapRanges(text, w).map(([a, b]) => text.slice(a, b)).join(" "), text);
    for (const l of wrap(text, w, 2)) assert.ok(strWidth(l) <= w, `${w}: ${l}`);
  }
  assert.deepEqual(wrap("", 10), [""]);
});

test("config: icons and width, bad values reported", () => {
  assert.deepEqual(parseConfig('icons = "nerd"\nwidth = 50 # comment\n').config, { icons: "nerd", width: 50 });
  const r = parseConfig('icons = "emoji"\nwidth = 5\nfoo');
  assert.deepEqual(r.config, { icons: "unicode", width: 42 });
  assert.equal(r.warnings.length, 3);
});
