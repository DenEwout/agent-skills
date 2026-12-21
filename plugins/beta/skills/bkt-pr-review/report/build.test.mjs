// node --test plugins/beta/skills/bkt-pr-review/report/build.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { addedLines, enrich, excerpt, render, suggestionLines } from "./build.mjs";

const here = dirname(fileURLToPath(import.meta.url));

test("addedLines reads the new side of -U0 hunks", () => {
  const diff = "@@ -3 +3,2 @@\n-a\n+b\n+c\n@@ -10,0 +12 @@\n+d\n@@ -20,2 +21,0 @@\n-x\n-y\n";
  assert.deepEqual([...addedLines(diff)], [3, 4, 12]);
});

test("excerpt: context around the finding, its lines marked, long ranges get a gap", () => {
  const text = Array.from({ length: 200 }, (_, k) => `line ${k + 1}`).join("\n") + "\n";
  const e = excerpt(text, 10, 11, (n) => (n === 11 ? "+" : " "));
  assert.deepEqual(e.map((l) => l.n), [6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
  assert.deepEqual(e.filter((l) => l.hit).map((l) => l.n), [10, 11]);
  assert.equal(e.find((l) => l.n === 11).t, "+");
  assert.equal(excerpt(text, 1, 1)[0].n, 1);
  assert.equal(excerpt(text, 500, 500).at(-1).n, 200, "a line past the end is clamped");
  const long = excerpt(text, 20, 150);
  assert.equal(long.length, 61);
  assert.ok(long[30].gap);
  assert.equal(excerpt("a\tb\n", 1, 1)[0].text, "a    b");
});

test("suggestionLines: the replaced lines removed, the new ones added", () => {
  assert.deepEqual(suggestionLines("a\nb\nc\n", 2, 2, "B1\nB2\n"), [{ n: 2, t: "-", text: "b" }, { t: "+", text: "B1" }, { t: "+", text: "B2" }]);
});

test("enrich and render against a real repo: code at the head, added lines, old side, unreadable files; data can't break out of the page", () => {
  const dir = mkdtempSync(join(tmpdir(), "review-build-"));
  const g = (...a) => execFileSync("git", ["-C", dir, ...a], { stdio: "pipe" }).toString();
  g("init", "-q", "-b", "main");
  g("config", "user.email", "t@example.com"); g("config", "user.name", "t");
  writeFileSync(join(dir, "A.java"), "one\ntwo\nthree\nfour\nfive\n");
  g("add", "."); g("commit", "-qm", "base");
  g("checkout", "-qb", "feature");
  writeFileSync(join(dir, "A.java"), "one\ntwo\nTHREE\nextra\nfive\n");
  g("commit", "-qam", "change");
  const data = enrich({
    pr: { workspace: "acme", repo: "api", id: 7, title: "</script><script>alert(1)</script>" },
    verdict: { proposal: "comment" },
    findings: [
      { n: 1, file: "A.java", line: 3, suggestion: { with: "three" } },
      { n: 2, file: "A.java", line: 4, side: "old" },
      { n: 3, file: "Missing.java", line: 1 },
      { n: 4, title: "general" },
    ],
  }, dir, "main");
  const [a, b, c, d] = data.findings;
  assert.deepEqual(a.code.lines.map((l) => `${l.n}${l.t}${l.hit ? "*" : ""}${l.text}`), ["1 one", "2 two", "3+*THREE", "4+extra", "5 five"]);
  assert.deepEqual(a.suggestion.lines, [{ n: 3, t: "-", text: "THREE" }, { t: "+", text: "three" }]);
  assert.deepEqual(b.code.lines.find((l) => l.hit), { n: 4, t: "-", text: "four", hit: true });
  assert.match(c.code.note, /Couldn't read Missing.java/);
  assert.equal(d.code, undefined);
  const html = render(readFileSync(join(here, "template.html"), "utf8"), data);
  assert.equal(html.match(/<\/script>/g).length, 2, "only the template's own script tags");
  assert.match(html, /<title>PR review: api #7<\/title>/);
  assert.ok(!html.includes("__DATA__") && !html.includes("__TITLE__"));
  const json = html.match(/id="review-data">(.*?)<\/script>/s)[1];
  assert.equal(JSON.parse(json).pr.title, "</script><script>alert(1)</script>");
});
