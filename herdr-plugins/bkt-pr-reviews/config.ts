// Config (<HERDR_PLUGIN_CONFIG_DIR>/config.toml) and the plugin's paths. Parsing is pure.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface Config {
  workspace: string; // Bitbucket Cloud workspace
  cloneRoot: string; // where clones live (<cloneRoot>/<repo>); never modified except `git fetch` + new worktrees
  worktreeRoot: string; // where review worktrees go; default <cloneRoot>/.pr-reviews
  bktBin: string; // the bkt binary; empty: found by findBkt (PATH, then ~/go/bin, ~/.local/bin, ...)
  bktEnvFile: string; // shell `export` lines with BKT_TOKEN etc., sourced for bkt when BKT_TOKEN isn't set
  pollMinutes: number; // incremental poll
  sweepMinutes: number; // full sweep of repos active in the sweep window
  sweepDays: number;
  staleDays: number; // review requests older than this fold under "stale"
  maxParallelReviews: number;
  idleMinutes: number; // the poller exits after this long with no open view and no live review session
  callBudget: number; // Bitbucket calls per clock hour the poller may spend (Bitbucket allows ~1000)
  reviewsWorkspace: string; // herdr workspace label for review sessions
  model: string;
  effort: string;
  icons: "unicode" | "nerd" | "ascii";
  width: number;
  widthPercent?: number; // `width = "33%"`: a share of the tab, wins over width
}

export const expand = (p: string) => (p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(1)) : p);

export function defaults(): Config {
  const cloneRoot = expand("~/IdeaProjects/acme");
  return {
    workspace: "acme", cloneRoot, worktreeRoot: join(cloneRoot, ".pr-reviews"), bktEnvFile: expand("~/.config/bkt/env"), bktBin: "", pollMinutes: 10, sweepMinutes: 60,
    sweepDays: 30, staleDays: 14, maxParallelReviews: 2, idleMinutes: 60, callBudget: 400, reviewsWorkspace: "reviews",
    model: "opus", effort: "medium", icons: "unicode", width: 42,
  };
}

const NUMBERS: Record<string, [keyof Config, number, number]> = {
  poll_minutes: ["pollMinutes", 1, 240], sweep_minutes: ["sweepMinutes", 10, 1440], sweep_days: ["sweepDays", 1, 365],
  stale_days: ["staleDays", 1, 365], max_parallel_reviews: ["maxParallelReviews", 1, 16], call_budget: ["callBudget", 20, 500],
  width: ["width", 34, 60], idle_minutes: ["idleMinutes", 5, 1440],
};
const STRINGS: Record<string, keyof Config> = {
  workspace: "workspace", bkt_env_file: "bktEnvFile", bkt_bin: "bktBin", clone_root: "cloneRoot", worktree_root: "worktreeRoot", reviews_workspace: "reviewsWorkspace",
  model: "model", effort: "effort",
};

/** Reads the `key = value` lines we support (a TOML subset). Unknown keys and bad values are ignored with a warning. */
export function parseConfig(src: string): { config: Config; warnings: string[] } {
  const config = defaults();
  const warnings: string[] = [];
  let worktreeSet = false;
  for (const raw of src.split("\n")) {
    const line = raw.replace(/(^|\s)#.*$/, "").trim();
    if (!line) continue;
    const m = line.match(/^([a-z_]+)\s*=\s*(.+)$/);
    if (!m) { warnings.push(`config: can't read "${line}"`); continue; }
    const v = m[2].trim().replace(/^"(.*)"$/, "$1");
    if (m[1] === "width" && /^([1-8]\d)%$/.test(v)) { config.widthPercent = +v.slice(0, -1); continue; }
    if (m[1] === "width") delete config.widthPercent;
    const num = NUMBERS[m[1]];
    if (num) {
      if (/^\d+$/.test(v) && +v >= num[1] && +v <= num[2]) (config as any)[num[0]] = +v;
      else warnings.push(`config: ${m[1]} must be ${num[1]} to ${num[2]}`);
    } else if (STRINGS[m[1]] && v) {
      const key = STRINGS[m[1]];
      (config as any)[key] = key === "cloneRoot" || key === "worktreeRoot" || key === "bktEnvFile" || key === "bktBin" ? expand(v) : v;
      if (key === "worktreeRoot") worktreeSet = true;
    } else if (m[1] === "icons" && (v === "unicode" || v === "nerd" || v === "ascii")) config.icons = v;
    else warnings.push(`config: ignored ${m[1]}`);
  }
  if (!worktreeSet) config.worktreeRoot = join(config.cloneRoot, ".pr-reviews");
  return { config, warnings };
}

/**
 * herdr's config dir for this plugin. Outside herdr (any other terminal, the CLI called by another program) there's no
 * HERDR_PLUGIN_CONFIG_DIR, so the same path is used, and the config is the same on every host.
 */
/** Demo mode (demo.sh): synthetic data; no poller, no Bitbucket, no sessions, no git. */
export const isDemo = (env = process.env) => env.BKT_PR_REVIEWS_DEMO === "1";
/** The demo's one-line note, long to short: the view shows the first that fits and never wraps it. */
export const DEMO_NOTE = ["demo data, nothing reaches Bitbucket", "demo data"];
// BKT_PR_REVIEWS_CONFIG_DIR wins over herdr's own (the demo uses its own config inside herdr too)
export const configDirOf = (env = process.env) => env.BKT_PR_REVIEWS_CONFIG_DIR || env.HERDR_PLUGIN_CONFIG_DIR ||
  join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "herdr", "plugins", "config", "bkt-pr-reviews");
export function loadConfig(dir: string | undefined = configDirOf()): { config: Config; warnings: string[] } {
  if (!dir) return { config: defaults(), warnings: [] };
  try { return parseConfig(readFileSync(join(dir, "config.toml"), "utf8")); }
  catch { return { config: defaults(), warnings: [] }; }
}

// ── paths ───────────────────────────────────────────────────────────────────────────────────────
/**
 * Shared data (cache, review records, poller lock and log) lives in ~/.local/state/bkt-pr-reviews, because the
 * Claude sessions that report back don't get the herdr plugin variables. Panel-only state (folds, panel
 * registry) lives in HERDR_PLUGIN_STATE_DIR. BKT_PR_REVIEWS_STATE overrides the data dir (tests, development).
 */
export const dataDirOf = () => process.env.BKT_PR_REVIEWS_STATE || join(homedir(), ".local", "state", "bkt-pr-reviews");
export const panelDirOf = () => process.env.HERDR_PLUGIN_STATE_DIR || join(dataDirOf(), "panel");
/**
 * Where the plugin's CLI is, for review sessions that don't get env vars from their host (hc can't set env
 * without hiding the agent). The skill reads <data>/cli.json: { "cli": ".../cli.ts" } and runs it with `node`.
 */
export function writePointer(dataDir: string, pluginDir: string) {
  mkdirSync(dataDir, { recursive: true });
  const tmp = join(dataDir, `cli.json.${process.pid}.tmp`);
  writeFileSync(tmp, JSON.stringify({ cli: join(pluginDir, "cli.ts") }));
  renameSync(tmp, join(dataDir, "cli.json"));
}

// ── open views: <data>/views/<pid>, touched every minute by each view ─────────────────────────
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
export function viewHeartbeat(dataDir: string) {
  const dir = join(dataDir, "views");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, String(process.pid)), new Date().toISOString());
}
export function viewGone(dataDir: string) { rmSync(join(dataDir, "views", String(process.pid)), { force: true }); }
/** Views with a live pid that beat in the last 3 minutes; stale files are removed. */
export function viewsAlive(dataDir: string, now = Date.now()): number {
  const dir = join(dataDir, "views");
  if (!existsSync(dir)) return 0;
  let n = 0;
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (alive(+f) && now - statSync(p).mtimeMs < 180_000) n++;
    else rmSync(p, { force: true });
  }
  return n;
}

export const paths = (dataDir: string) => ({
  cache: join(dataDir, "cache.json"),
  lock: join(dataDir, "poller.lock"),
  log: join(dataDir, "poller.log"),
  pollRequest: join(dataDir, "poll.request"),
  reviews: join(dataDir, "reviews"),
});

/** `acme/billing#369` → parts; also accepts `billing#369` with the default workspace. */
export function parseKey(s: string, workspace = "acme"): { workspace: string; repo: string; id: number } | undefined {
  const m = s.trim().match(/^(?:([\w.-]+)\/)?([\w.-]+)#(\d+)$/);
  return m ? { workspace: m[1] ?? workspace, repo: m[2], id: +m[3] } : undefined;
}
export const keyOf = (workspace: string, repo: string, id: number) => `${workspace}/${repo}#${id}`;
export const fileOf = (key: string) => key.replace(/[\/#]/g, "__") + ".json";
