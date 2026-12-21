// The --json CLI, run as the real program against a temp HOME and vault (format.ts reads HOME at import).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HERE = import.meta.dirname;
const MAIN = join(HERE, "..", "journal.ts");
const FIX = join(HERE, "fixtures", "real");

function world() {
  const d = mkdtempSync(join(tmpdir(), "journal-json-"));
  const home = join(d, "home"), vault = join(d, "vault"), code = join(d, "code", "acme", "repo");
  const jdir = join(vault, "Journal");
  for (const x of [join(home, ".config", "auto-journal"), join(home, ".local", "state", "auto-journal", "acme"), jdir, code]) mkdirSync(x, { recursive: true });
  cpSync(join(FIX, "2026-12-20-daily.md"), join(jdir, "2026-12-20-daily.md"));
  cpSync(join(FIX, "2026-12-20.jsonl"), join(home, ".local", "state", "auto-journal", "acme", "2026-12-20.jsonl"));
  writeFileSync(join(home, ".config", "auto-journal", "scopes.json"), JSON.stringify([
    { scope: "acme", codeDirs: [join(d, "code", "acme")], vault, journalDir: "Journal", title: "ACME" },
    { scope: "personal", codeDirs: [join(d, "code", "personal")], vault, journalDir: "Personal", title: "Personal" },
  ]));
  // a fake claude that appends the line to the note, like the journaler would
  const claude = join(d, "fakeclaude");
  writeFileSync(claude, `#!/bin/sh\necho "$2" > "${d}/prompt"\n[ "$2" = "/journal acme fail" ] && { echo boom; exit 3; }\nexit 0\n`);
  chmodSync(claude, 0o755);
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "", HOME: home, TZ: "Europe/Brussels", AUTO_JOURNAL_NOW: "2026-12-20T21:40:00",
    AUTO_JOURNAL_CLAUDE: claude,
  };
  const cli = (...a: string[]) => {
    const r = spawnSync(process.execPath, [MAIN, ...a, "--json", ...(a.includes("--scope") ? [] : ["--cwd", code])], { env, encoding: "utf8" });
    assert.equal(r.stderr, "", r.stderr);
    assert.equal(r.status, JSON.parse(r.stdout).ok === false ? (r.status === 2 ? 2 : 1) : 0);
    return { code: r.status, out: JSON.parse(r.stdout) };
  };
  return { d, home, note: join(jdir, "2026-12-20-daily.md"), cli, env };
}
const rows = (s: any) => s.sections.flatMap((x: any) => x.items);
const byText = (s: any, kind: string, part: string) => rows(s).find((r: any) => r.kind === kind && r.text.includes(part));

test("state: versioned document with header totals, sections and rows", () => {
  const { cli } = world();
  const { code, out } = cli("state");
  assert.equal(code, 0);
  assert.equal(out.v, 1);
  assert.deepEqual(out.scope, { id: "acme", title: "ACME" });
  assert.equal(out.scopes.length, 2);
  assert.equal(out.day, "2026-12-20");
  assert.equal(out.dayName, "Sun 20 Dec");
  assert.equal(out.relative, "today");
  assert.deepEqual(out.total, { minutes: 195, confirmed: 75, estimated: 120, text: "3h15 · 1h15 confirmed · ~2h est." });
  assert.deepEqual(out.sections.map((s: any) => [s.id, s.title, s.count, s.summary]),
    [["notes", "Notes", 6, "6"], ["time", "Time", 6, "3h15 ~2h · 2 gaps"], ["todos", "Open todos", 1, "1 open · all days"]]);
  const e = byText(out, "entry", "stale SQL");
  assert.deepEqual({ ...e, id: undefined }, {
    id: undefined, section: "time", kind: "entry", status: "estimated", text: "Fix stale SQL connections in DOCS migration",
    detail: "1h30  BILLING-2881  18:00-21:45 ·4", auto: true, actions: ["confirm", "adjust"],
    minutes: 90, duration: "1h30", ticket: "BILLING-2881", ranges: ["18:00-18:30", "18:45-19:00", "19:45-20:15", "21:30-21:45"],
  });
  assert.match(e.id, /^entry-[0-9a-f]{10}$/);
  const note = byText(out, "note", "Standup");
  assert.equal(note.text, "Standup: Robin is out tomorrow"); // wiki link resolved, no marker
  assert.deepEqual(note.links, [[9, 14]]);
  const gap = rows(out).find((r: any) => r.kind === "gap");
  assert.deepEqual([gap.from, gap.to, gap.minutes, gap.fill, gap.actions], ["19:15", "19:45", 30, "19:15-19:45 ", ["fill"]]);
  const todo = rows(out).find((r: any) => r.kind === "todo");
  assert.deepEqual([todo.day, todo.detail, todo.status, todo.section], ["2026-12-20", "20 Dec", "open", "todos"]);
  assert.deepEqual(Object.keys(out).slice(0, 2), ["v", "cwd"]);
  assert.deepEqual(todo.actions, ["check"]);
  for (const r of rows(out)) assert.ok(!/\^auto|\[\[|::|`/.test(r.text), r.text);
  // ids are unique and stable between calls
  const ids = rows(out).map((r: any) => r.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(rows(cli("state").out).map((r: any) => r.id), ids);
});

test("scope by --scope or folder; no scope is an error in the document, not a crash", () => {
  const { cli } = world();
  assert.equal(cli("state", "--scope", "personal").out.scope.id, "personal");
  assert.equal(cli("state", "--scope", "personal").out.hasNote, false);
  const r = spawnSync(process.execPath, [MAIN, "--json", "state", "--cwd", "/nowhere"], { env: world().env, encoding: "utf8" });
  const out = JSON.parse(r.stdout);
  assert.equal(out.scope, null);
  assert.deepEqual(out.sections, []);
  assert.match(out.errors[0], /no journal scope for \/nowhere/);
  assert.equal(cli("state", "--day", "2026-12-19").out.relative, "yesterday");
  assert.equal(cli("state", "--day", "bad").code, 2);
});

test("confirm, adjust, confirm-day: write the note safely and return the new state", () => {
  const { cli, note } = world();
  const s = cli("state").out;
  const e = byText(s, "entry", "stale SQL");
  let r = cli("confirm", e.id).out;
  assert.deepEqual([r.ok, r.message], [true, "confirmed"]);
  assert.equal(r.state.total.estimated, 30);
  assert.ok(!readFileSync(note, "utf8").split("\n").find((l) => l.includes("stale SQL"))!.includes("^auto-"));
  // the id changed with the line; the old one is gone
  r = cli("confirm", e.id).out;
  assert.deepEqual([r.ok, r.message], [false, "that row is gone: reloaded"]);
  const confirmed = byText(r.state, "entry", "stale SQL");
  assert.deepEqual(cli("confirm", confirmed.id).out.message, "already confirmed");
  r = cli("adjust", confirmed.id, "+1").out;
  assert.equal(r.ok, true);
  assert.equal(byText(r.state, "entry", "stale SQL").minutes, 105);
  r = cli("adjust", byText(r.state, "entry", "stale SQL").id, "-1").out;
  assert.equal(byText(r.state, "entry", "stale SQL").minutes, 90);
  assert.equal(cli("adjust", confirmed.id, "5").code, 2);
  r = cli("confirm-day").out;
  assert.deepEqual([r.ok, r.state.total.estimated], [true, 0]);
  assert.deepEqual(cli("confirm-day").out.message, "nothing to confirm");
  assert.deepEqual(cli("confirm", byText(r.state, "note", "Standup").id).out.message, "not a time entry");
});

test("check: a task in Notes and a todo; refused when done", () => {
  const { cli, note } = world();
  const t = rows(cli("state").out).find((r: any) => r.kind === "task");
  let r = cli("check", t.id).out;
  assert.equal(r.ok, true);
  assert.match(readFileSync(note, "utf8"), /- \[x\] Ask \[\[Sam\]\].* ✅ 2026-12-20/);
  const done = rows(r.state).find((x: any) => x.kind === "task");
  assert.deepEqual([done.done, done.doneDay, done.actions, done.status], [true, "2026-12-20", [], "done"]);
  assert.equal(cli("check", done.id).out.message, "already done");
  assert.equal(rows(r.state).filter((x: any) => x.kind === "todo").length, 0);
  assert.equal(r.state.sections.find((x: any) => x.id === "todos").empty, "no open todos");
});

test("add: starts the detached run, reports it pending, then logged once; failures carry the output", async () => {
  const { cli, d, home } = world();
  let r = cli("add", "2h", "BILLING-1", "review").out;
  assert.equal(r.ok, true);
  assert.match(r.run, /^\d+-[a-z0-9]{4}$/);
  assert.deepEqual(r.state.runs.map((x: any) => [x.id, x.text]), [[r.run, "2h BILLING-1 review"]]);
  // outside herdr the state dir is herdr's own for the plugin, shared by every host
  const runs = join(home, ".local", "state", "herdr", "plugins", "journal", "runs");
  for (let i = 0; i < 50 && !readdirSync(runs).some((f) => f.endsWith(".exit")); i++) await new Promise((ok) => setTimeout(ok, 100));
  assert.equal(readFileSync(join(d, "prompt"), "utf8").trim(), "/journal acme 2h BILLING-1 review");
  r = cli("state").out;
  assert.deepEqual([r.runs, r.logged], [[], ["2h BILLING-1 review"]]);
  assert.deepEqual(cli("state").out.logged, []); // reported once
  r = cli("add", "fail").out;
  for (let i = 0; i < 50 && !readdirSync(runs).some((f) => f.endsWith(".exit")); i++) await new Promise((ok) => setTimeout(ok, 100));
  const failed = cli("state").out.runs[0];
  assert.deepEqual([failed.status, failed.text, failed.detail], ["failed", "fail", "exit 3: boom"]);
  assert.equal(cli("add", "  ").out.message, "nothing to send");
  assert.ok(!existsSync(join(home, ".config", "herdr")), "reads config, never creates it");
});

test("unknown command and missing id are usage errors (exit 2)", () => {
  const { cli } = world();
  assert.equal(cli("nope").code, 2);
  assert.equal(cli("confirm").code, 2);
});

test("both argument orders, exit 1 on a refused action, text without --json", () => {
  const { env } = world();
  const run = (...a: string[]) => spawnSync(process.execPath, [MAIN, ...a, "--cwd", "/nowhere"], { env, encoding: "utf8" });
  assert.equal(JSON.parse(run("--json", "state").stdout).v, 1);
  assert.equal(JSON.parse(run("state", "--json").stdout).v, 1);
  assert.equal(JSON.parse(run("state").stdout).v, 1); // indented
  const r = run("confirm-day");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no journal scope/);
  assert.equal(run("confirm", "--json").status, 1); // no scope wins over the missing id
});

test("config outside herdr: herdr's own config path for the plugin, XDG_CONFIG_HOME respected", () => {
  const { env, home } = world();
  const out = (extra: Record<string, string>) => {
    const r = spawnSync(process.execPath, [MAIN, "--snapshot", "--width", "42", "--height", "14"], { env: { ...env, AUTO_JOURNAL_CWD: "/nowhere", ...extra }, encoding: "utf8" });
    return r.stdout;
  };
  assert.match(out({}), /─/); // unicode by default
  const dir = join(home, ".config", "herdr", "plugins", "config", "journal");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "config.toml"), 'icons = "ascii"\n');
  assert.match(out({}), /^-{42}$/m);
  const xdg = join(home, "xdg");
  mkdirSync(join(xdg, "herdr", "plugins", "config", "journal"), { recursive: true });
  writeFileSync(join(xdg, "herdr", "plugins", "config", "journal", "config.toml"), 'icons = "unicode"\n');
  assert.match(out({ XDG_CONFIG_HOME: xdg }), /─/);
  // herdr's own variable wins, as in a herdr pane
  assert.match(out({ XDG_CONFIG_HOME: xdg, HERDR_PLUGIN_CONFIG_DIR: dir }), /^-{42}$/m);
});
