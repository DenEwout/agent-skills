// Builds the review report page: template.html with the review's data in it, plus the code each finding is
// about, read from the worktree. The skill writes the JSON; this adds what can be looked up, so the code in
// the report is the code in the PR, not a retyped copy.
//
//   node build.mjs <review.json> --worktree <dir> --base origin/<target> --out <report.html>
//
// review.json (see SKILL.md for the meaning of each field):
//   { pr: { workspace, repo, id, title, author, source, target, head, url },
//     jira: [{ key, summary, url }], jiraNote?, verdict: { proposal: approve|request_changes|comment, reason },
//     assessment: { blastRadius: { rating: low|medium|high, answer, points: [] },
//                   proof: { rating: proven|partly|unproven, answer, points: [] },
//                   simpler: { rating: no|somewhat|yes, answer, footprint: { state: ok|concern, text }, nfr: {…}, scope: {…} } },
//     since?: { text, items: [] }, ticketFit: [{ heading, items: [{ state: covered|partial|missing|note, text }] }],
//     findings: [{ n, severity: important|minor|nit, title, file?, line?, endLine?, side?: new|old, status?,
//                  explanation, comment, suggestion?: { note?, from?, to?, with } }],
//     discussion: [{ author, file?, line?, resolved, text, replies: [{ author, text }] }], discussionNote?,
//     notReviewed: [{ what, why }] }
//
// Per finding with a file and a line it adds `code.lines`: the lines around it at the PR's head (`side: "old"`:
// at the merge base), `+` on lines the PR added, the finding's own lines marked. A suggestion
// `{ from, to, with }` becomes a diff: the lines from..to removed, `with` added (from/to default to the
// finding's lines). Text fields are plain text; `code` in backticks is the only markup.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const CONTEXT = 4; // lines shown before and after a finding
const MAX_LINES = 60; // of one excerpt; longer ranges get a gap in the middle

export const git = (worktree, args) => execFileSync("git", ["-C", worktree, ...args], { encoding: "utf8", maxBuffer: 64 << 20, stdio: ["ignore", "pipe", "pipe"] });

/** New-side line numbers a unified diff with -U0 adds. */
export function addedLines(diff) {
  const added = new Set();
  for (const m of diff.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = +m[1], count = m[2] === undefined ? 1 : +m[2];
    for (let k = 0; k < count; k++) added.add(start + k);
  }
  return added;
}

/** Lines from..to of a file with CONTEXT around them; `marks` gives + or - per line number. */
export function excerpt(text, from, to, marks = () => " ") {
  const all = text.replace(/\n$/, "").split("\n");
  from = Math.max(1, Math.min(from, all.length));
  to = Math.max(from, Math.min(to, all.length));
  const first = Math.max(1, from - CONTEXT), last = Math.min(all.length, to + CONTEXT);
  const lines = [];
  for (let n = first; n <= last; n++) lines.push({ n, t: marks(n), text: all[n - 1].replace(/\t/g, "    "), ...(n >= from && n <= to ? { hit: true } : {}) });
  if (lines.length <= MAX_LINES) return lines;
  const keep = Math.floor(MAX_LINES / 2);
  return [...lines.slice(0, keep), { gap: true }, ...lines.slice(-keep)];
}

/** A suggestion as diff lines: the replaced lines removed, the new ones added. */
export function suggestionLines(text, from, to, replacement) {
  const all = text.replace(/\n$/, "").split("\n");
  const out = [];
  for (let n = Math.max(1, from); n <= Math.min(to, all.length); n++) out.push({ n, t: "-", text: all[n - 1].replace(/\t/g, "    ") });
  for (const l of String(replacement).replace(/\n$/, "").split("\n")) out.push({ t: "+", text: l.replace(/\t/g, "    ") });
  return out;
}

export function enrich(data, worktree, base) {
  const cache = new Map();
  const once = (key, f) => { if (!cache.has(key)) { try { cache.set(key, f()); } catch { cache.set(key, undefined); } } return cache.get(key); };
  const mergeBase = () => once("mb", () => git(worktree, ["merge-base", base, "HEAD"]).trim());
  const fileAt = (rev, file) => once(`f:${rev}:${file}`, () => git(worktree, ["show", `${rev}:${file}`]));
  const added = (file) => once(`a:${file}`, () => addedLines(git(worktree, ["diff", "-U0", `${base}...HEAD`, "--", file]))) ?? new Set();
  for (const f of data.findings ?? []) {
    if (!f.file || !f.line) continue;
    const old = f.side === "old";
    const text = old ? fileAt(mergeBase(), f.file) : fileAt("HEAD", f.file);
    const from = +f.line, to = +(f.endLine ?? f.line);
    if (text === undefined) { f.code ??= { note: `Couldn't read ${f.file} at ${old ? "the merge base" : "the PR head"}.` }; continue; }
    const plus = old ? new Set() : added(f.file);
    f.code ??= { lines: excerpt(text, from, to, (n) => (old ? (n >= from && n <= to ? "-" : " ") : plus.has(n) ? "+" : " ")) };
    const s = f.suggestion;
    if (s && !s.lines && s.with != null) s.lines = suggestionLines(text, +(s.from ?? from), +(s.to ?? s.from ?? to), s.with);
  }
  return data;
}

export function render(template, data) {
  const title = `PR review: ${data.pr.repo} #${data.pr.id}`;
  const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  // inside a <script> block: no "<" may survive, or a "</script>" in the data would end it
  const json = JSON.stringify(data).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
  return template.replace("__TITLE__", () => esc(title)).replace("__DATA__", () => json);
}

function main(argv) {
  const flag = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const input = argv.find((a, i) => !a.startsWith("--") && !(i > 0 && argv[i - 1].startsWith("--")));
  const worktree = flag("--worktree"), base = flag("--base"), out = flag("--out");
  if (!input || !worktree || !base || !out) {
    console.error("usage: node build.mjs <review.json> --worktree <dir> --base origin/<target> --out <report.html>");
    process.exit(2);
  }
  const data = JSON.parse(readFileSync(input, "utf8"));
  for (const k of ["pr", "verdict", "findings"]) if (!data[k]) { console.error(`build: review.json has no "${k}"`); process.exit(2); }
  const template = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "template.html"), "utf8");
  enrich(data, worktree, base);
  writeFileSync(out, render(template, data));
  const withCode = data.findings.filter((f) => f.code?.lines).length;
  console.log(`${out}: ${data.findings.length} finding(s), ${withCode} with code, ${data.findings.filter((f) => f.suggestion?.lines).length} with a suggested change`);
  for (const f of data.findings) if (f.code?.note) console.log(`  finding ${f.n}: ${f.code.note}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main(process.argv.slice(2));
