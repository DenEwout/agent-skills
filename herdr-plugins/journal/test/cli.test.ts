// The CLI called by another program without a terminal, in a bare environment (no HERDR_*, PATH=/usr/bin:/bin,
// cwd /, stdin closed).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DIR = join(import.meta.dirname, "..");
const FIX = join(import.meta.dirname, "fixtures", "real");

function world() {
  const d = mkdtempSync(join(tmpdir(), "journal-bin-"));
  const home = join(d, "home"), vault = join(d, "vault"), code = join(d, "code", "acme", "repo");
  for (const x of [join(home, ".config", "auto-journal"), join(home, ".cache", "herdr-plugins"), join(vault, "Journal"), code, join(d, "bin")])
    mkdirSync(x, { recursive: true });
  cpSync(join(FIX, "2026-12-20-daily.md"), join(vault, "Journal", "2026-12-20-daily.md"));
  writeFileSync(join(home, ".config", "auto-journal", "scopes.json"),
    JSON.stringify([{ scope: "acme", codeDirs: [join(d, "code", "acme")], vault, journalDir: "Journal", title: "ACME" }]));
  const bare = { HOME: home, PATH: "/usr/bin:/bin", TZ: "Europe/Brussels", AUTO_JOURNAL_NOW: "2026-12-20T21:40:00" };
  const run = (args: string[], env: Record<string, string> = bare, cwd = "/") =>
    spawnSync(process.execPath, ["--no-warnings", join(DIR, "journal.ts"), ...args], { env, cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  return { d, home, code, bare, run };
}

test("called by another program without a terminal: JSON only on stdout, nothing on stderr, no prompt", () => {
  const { code, run } = world();
  const r = run(["state", "--json", "--cwd", code]);
  assert.equal(r.stderr, "");
  assert.equal(r.status, 0);
  const doc = JSON.parse(r.stdout);
  assert.equal(doc.v, 1);
  assert.equal(doc.scope.id, "acme");
  assert.equal(r.stdout.trim().split("\n").length, 1);
});

test("bare environment: add finds claude only through PATH or AUTO_JOURNAL_CLAUDE, and says so", async () => {
  const { d, home, code, bare, run } = world();
  // no claude on /usr/bin:/bin: the run fails with exit 127 and the state says how to fix it
  let r = run(["add", "1h X-1 test", "--json", "--cwd", code]);
  assert.equal(r.stderr, "");
  assert.equal(JSON.parse(r.stdout).ok, true);
  const runs = join(home, ".local", "state", "herdr", "plugins", "journal", "runs");
  const wait = async () => { for (let i = 0; i < 50; i++) { const s = JSON.parse(run(["state", "--json", "--cwd", code]).stdout); if (s.runs.some((x: any) => x.status !== "pending") || s.logged.length) return s; await new Promise((ok) => setTimeout(ok, 100)); } };
  let s: any = await wait();
  assert.equal(s.runs[0].status, "failed");
  assert.match(s.runs[0].detail, /claude not found on PATH \(set AUTO_JOURNAL_CLAUDE\)/);
  // the native installer's ~/.local/bin/claude is found without PATH
  mkdirSync(join(home, ".local", "bin"), { recursive: true });
  const local = join(home, ".local", "bin", "claude");
  writeFileSync(local, `#!/bin/sh\necho local > "${d}/local-claude"\nexit 0\n`);
  chmodSync(local, 0o755);
  run(["add", "30min X-2 local", "--json", "--cwd", code]);
  s = await wait();
  assert.deepEqual(s.logged, ["30min X-2 local"]);
  assert.equal(readFileSync(join(d, "local-claude"), "utf8").trim(), "local");
  // a claude on PATH comes first
  const claude = join(d, "bin", "claude");
  writeFileSync(claude, `#!/bin/sh\necho "$@" > "${d}/claude-args"\nexit 0\n`);
  chmodSync(claude, 0o755);
  r = run(["add", "1h X-1 test", "--json", "--cwd", code], { ...bare, PATH: `${join(d, "bin")}:/usr/bin:/bin` });
  assert.equal(r.stderr, "");
  s = await wait();
  assert.deepEqual(s.logged, ["1h X-1 test"]);
  assert.match(readFileSync(join(d, "claude-args"), "utf8"), /^-p \/journal acme 1h X-1 test --model sonnet --permission-mode acceptEdits/);
  void runs;
});
