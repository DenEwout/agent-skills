// How bkt gets its token: from the environment, from the env file through sh, or a fast failure.
// A fake bkt (a shell script) says whether it saw a token, never what it is.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { bktAuth, bktCommand, bktRunner, findBkt, NO_TOKEN } from "../bitbucket.ts";

const dir = mkdtempSync(join(tmpdir(), "bkt auth '"));
const ran = join(dir, "ran");
const fake = join(dir, "fake bkt");
writeFileSync(fake, `#!/bin/sh
touch "${ran}"
# stdin must be closed: a read gets EOF at once
if read -r line; then echo "stdin was open" >&2; exit 3; fi
[ -n "$BKT_TOKEN" ] || { echo "no token" >&2; exit 4; }
echo "{\\"token\\":true,\\"host\\":\\"$BKT_HOST\\",\\"args\\":\\"$*\\"}"
`);
chmodSync(fake, 0o755);
const envFile = join(dir, "bkt env");
writeFileSync(envFile, 'export BKT_TOKEN="s3cret-value"\nexport BKT_HOST="bitbucket.org"\n', { mode: 0o600 });

async function withEnv<T>(token: string | undefined, f: () => Promise<T>): Promise<T> {
  const old = process.env.BKT_TOKEN;
  if (token === undefined) delete process.env.BKT_TOKEN; else process.env.BKT_TOKEN = token;
  try { return await f(); } finally { if (old === undefined) delete process.env.BKT_TOKEN; else process.env.BKT_TOKEN = old; }
}

test("bktAuth: env wins, then an existing file, else none", () => {
  assert.deepEqual(bktAuth(envFile, { BKT_TOKEN: "x" }), { kind: "env" });
  assert.deepEqual(bktAuth(envFile, {}), { kind: "file", file: envFile });
  assert.deepEqual(bktAuth(join(dir, "missing"), {}), { kind: "none" });
  assert.deepEqual(bktAuth("", {}), { kind: "none" });
});

test("bktCommand: the file path and args are positional, never in the script text", () => {
  const [cmd, argv] = bktCommand("bkt", ["api", "/user"], { kind: "file", file: envFile })!;
  assert.equal(cmd, "sh");
  assert.ok(!argv[1].includes(envFile));
  assert.deepEqual(argv.slice(3), [envFile, "bkt", "api", "/user"]);
  assert.deepEqual(bktCommand("bkt", ["x"], { kind: "env" }), ["bkt", ["x"]]);
  assert.equal(bktCommand("bkt", ["x"], { kind: "none" }), undefined);
});

test("runner: token from the environment, stdin closed", async () => {
  const out = await withEnv("from-env", () => bktRunner(join(dir, "missing"), fake)(["api", "/user"]));
  const r = JSON.parse(out);
  assert.deepEqual([r.token, r.args], [true, "api /user"]);
});

test("runner: no BKT_TOKEN, env file sourced through sh; the token never shows up in output", async () => {
  const out = await withEnv(undefined, () => bktRunner(envFile, fake)(["api", "/user", "-X", "GET"]));
  assert.deepEqual(JSON.parse(out), { token: true, host: "bitbucket.org", args: "api /user -X GET" });
  assert.ok(!out.includes("s3cret"));
});

test("runner: neither → fails fast with the header message, bkt never runs", async () => {
  const { rmSync } = await import("node:fs");
  rmSync(ran, { force: true });
  await withEnv(undefined, () => assert.rejects(bktRunner(join(dir, "missing"), fake)(["api", "/user"]), { message: NO_TOKEN }));
  assert.equal(existsSync(ran), false);
});

test("runner: a broken env file fails with a fixed message, not its contents", async () => {
  const bad = join(dir, "bad env");
  writeFileSync(bad, 'export BKT_TOKEN="s3cret-value\nif then fi (\n');
  const err = await withEnv(undefined, () => bktRunner(bad, fake)(["api", "/user"]).then(() => undefined, (e) => e as Error));
  assert.ok(err, "rejected");
  assert.match(err!.message, /bkt env file failed to load/);
  assert.ok(!err!.message.includes("s3cret"));
});

test("client: no token is not retried, and the message stays one line for the header", async () => {
  const { Bitbucket } = await import("../bitbucket.ts");
  const slept: number[] = [];
  const bb = new Bitbucket({ run: bktRunner(join(dir, "missing"), fake), budget: 10, calls: { hour: "x", count: 0 }, sleep: async (ms) => { slept.push(ms); } });
  await withEnv(undefined, () => assert.rejects(bb.get("/user", {}), { message: NO_TOKEN }));
  assert.deepEqual(slept, []);
});

test("findBkt: override, config, PATH, then the usual install dirs", () => {
  const home = mkdtempSync(join(tmpdir(), "bkt-home-"));
  assert.equal(findBkt("", { BKT_PR_REVIEWS_BKT: "/x/bkt" }, home), "/x/bkt");
  assert.equal(findBkt("/cfg/bkt", { PATH: "/bin" }, home), "/cfg/bkt");
  assert.equal(findBkt("", { PATH: "/usr/bin:/bin" }, home), "bkt", "not found: left to spawn's error");
  mkdirSync(join(home, "go", "bin"), { recursive: true });
  writeFileSync(join(home, "go", "bin", "bkt"), "#!/bin/sh\n", { mode: 0o755 });
  assert.equal(findBkt("", { PATH: "/usr/bin:/bin" }, home), join(home, "go", "bin", "bkt"));
  assert.equal(findBkt("", { PATH: dir }, home), join(home, "go", "bin", "bkt"), "PATH has no bkt, only 'fake bkt'");
});
