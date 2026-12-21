// Read-only Bitbucket Cloud client on top of `bkt api`. Every call is a GET (forced with -X GET), retried with
// backoff on network errors, counted against an hourly budget, and stopped on 429.
import { spawn } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

/** Runs `bkt` with args and resolves stdout; rejects with an Error whose message holds stderr. */
export type Runner = (args: string[]) => Promise<string>;

// ── how bkt gets its token ──────────────────────────────────────────────────────────────────────
// There's no keyring on a headless host: bkt reads BKT_TOKEN (and BKT_HOST, BKT_USERNAME) from its
// environment, and without it falls back to an encrypted file store that asks for a passphrase. A login shell
// gets them from ~/.config/bkt/env (sourced by ~/.bashrc); a bare environment (a detached poller, another program's exec,
// hc) doesn't. So when BKT_TOKEN is missing, bkt runs through sh, which sources that file first. The values
// are never read, logged or printed here. Neither available: fail fast, bkt never gets to prompt.
export const NO_TOKEN = "bkt has no token: set BKT_TOKEN or ~/.config/bkt/env";
export type BktAuth = { kind: "env" } | { kind: "file"; file: string } | { kind: "none" };
export function bktAuth(envFile: string, env: NodeJS.ProcessEnv = process.env): BktAuth {
  if (env.BKT_TOKEN) return { kind: "env" };
  if (envFile && existsSync(envFile)) return { kind: "file", file: envFile };
  return { kind: "none" };
}
/** The command and argv that run `bin args` with the token in place; undefined when there's no token. */
export function bktCommand(bin: string, args: string[], auth: BktAuth): [string, string[]] | undefined {
  if (auth.kind === "env") return [bin, args];
  if (auth.kind === "none") return undefined;
  // the path and bkt's args are positional parameters, never part of the script text. A syntax error in a
  // sourced file ends sh at once (before any `||`), so it's tried in a subshell first, all output dropped.
  return ["sh", ["-c", 'f=$1; shift; ( . "$f" ) >/dev/null 2>&1 || { echo "bkt env file failed to load" >&2; exit 97; }; . "$f"; exec "$@"', "bkt-env", auth.file, bin, ...args]];
}

/**
 * The bkt binary: BKT_PR_REVIEWS_BKT, the bkt_bin config key, PATH, then the usual install dirs. A bare
 * environment (PATH=/usr/bin:/bin) doesn't have ~/go/bin or ~/.local/bin, where bkt usually is.
 */
export function findBkt(configured = "", env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  if (env.BKT_PR_REVIEWS_BKT) return env.BKT_PR_REVIEWS_BKT;
  if (configured) return configured;
  const dirs = [...(env.PATH ?? "").split(delimiter), join(home, "go", "bin"), join(home, ".local", "bin"), "/usr/local/bin", "/opt/homebrew/bin"];
  for (const d of dirs.filter(Boolean)) {
    try { accessSync(join(d, "bkt"), constants.X_OK); return join(d, "bkt"); } catch { /* next */ }
  }
  return "bkt";
}

/** Runs bkt with stdin closed, so it can never prompt. `envFile`: see bktAuth. */
export const bktRunner = (envFile: string, bin = findBkt(), timeoutMs = 60_000): Runner => (args) =>
  new Promise((resolve, reject) => {
    const cmd = bktCommand(bin, args, bktAuth(envFile));
    if (!cmd) return reject(new Error(NO_TOKEN));
    const p = spawn(cmd[0], cmd[1], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    const t = setTimeout(() => { p.kill("SIGTERM"); reject(new Error(`bkt timed out after ${timeoutMs / 1000}s`)); }, timeoutMs);
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", (e) => { clearTimeout(t); reject(new Error(`can't run ${bin}: ${e.message}`)); });
    p.on("close", (code) => {
      clearTimeout(t);
      if (code === 0) resolve(out);
      else reject(new Error((err || out).trim().split("\n").slice(-3).join(" ").slice(0, 300) || `bkt exit ${code}`));
    });
  });

export class RateLimited extends Error {}
export class BudgetExhausted extends Error {}

/** Calls per clock hour, persisted in the cache so restarts don't reset it. */
export interface Calls { hour: string; count: number }
export const hourOf = (now: number) => new Date(now).toISOString().slice(0, 13);

const TRANSIENT = /timed out|timeout|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|connection|TLS|EOF|50[0234]\b|temporar/i;
const RATE = /\b429\b|rate.?limit|too many requests/i;

export interface ClientOptions {
  run: Runner;
  budget: number; // calls per hour
  calls: Calls;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (s: string) => void;
  retries?: number;
}

export class Bitbucket {
  calls: Calls;
  private o: Required<Omit<ClientOptions, "calls">>;
  constructor(o: ClientOptions) {
    this.calls = { ...o.calls };
    this.o = {
      now: Date.now, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), log: () => {}, retries: 3, ...o,
    } as any;
  }

  /** Calls left in this clock hour. */
  remaining(): number {
    const h = hourOf(this.o.now());
    if (this.calls.hour !== h) this.calls = { hour: h, count: 0 };
    return this.o.budget - this.calls.count;
  }

  /** GET a path relative to https://api.bitbucket.org/2.0 with query params. */
  async get(path: string, params: Record<string, string | number> = {}): Promise<any> {
    const args = ["api", path, "-X", "GET", "--json"];
    for (const [k, v] of Object.entries(params)) args.push("-P", `${k}=${v}`);
    for (let attempt = 0; ; attempt++) {
      if (this.remaining() <= 0) throw new BudgetExhausted(`call budget of ${this.o.budget}/h used up`);
      this.calls.count++;
      try {
        return JSON.parse(await this.o.run(args));
      } catch (e) {
        const msg = (e as Error).message;
        if (RATE.test(msg)) throw new RateLimited(`rate limited by Bitbucket: ${msg}`);
        if (attempt >= this.o.retries || !TRANSIENT.test(msg)) throw e;
        const wait = [2000, 8000, 30000][attempt] ?? 30000;
        this.o.log(`GET ${path} failed (${msg}); retry ${attempt + 1} in ${wait / 1000}s`);
        await this.o.sleep(wait);
      }
    }
  }

  /**
   * Follows `next` links. `stop(values)` is asked after each page and ends paging early when it returns true.
   */
  async getAll(path: string, params: Record<string, string | number>, o: { maxPages?: number; stop?: (page: any[]) => boolean } = {}): Promise<any[]> {
    const out: any[] = [];
    let p: { path: string; params: Record<string, string | number> } | undefined = { path, params };
    for (let page = 0; p && page < (o.maxPages ?? 10); page++) {
      const r = await this.get(p.path, p.params);
      const values = r.values ?? [];
      out.push(...values);
      if (o.stop?.(values)) break;
      p = r.next ? splitNext(r.next) : undefined;
    }
    return out;
  }
}

/** A `next` URL → path relative to /2.0 plus its query params. */
export function splitNext(next: string): { path: string; params: Record<string, string> } {
  const u = new URL(next);
  const params: Record<string, string> = {};
  u.searchParams.forEach((v, k) => (params[k] = v));
  return { path: u.pathname.replace(/^\/2\.0/, ""), params };
}
