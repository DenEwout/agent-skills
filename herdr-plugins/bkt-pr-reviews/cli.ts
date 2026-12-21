// Small CLI for review sessions and for me. Run with plain node: node cli.ts <command>
//   report <ws>/<repo>#<id> --status running|ready|waiting|failed|posted [--artifact URL] [--message TEXT]
//       what the session reports back; the panel shows it. `posted` also asks the poller for a poll now.
//   show <ws>/<repo>#<id>     the PR's review record and cache entry as JSON (previous artifact URL, need)
//   poll                      ask the poller for a poll now (starts the poller if it isn't running)
//   status                    poller state, call count and what needs me, as plain text
//   check                     one GET /user through the poller's bkt client: is bkt's token reachable from here?
//
// Machine-readable interface for any front end (the terminal view calls the same functions in backend.ts).
// With --json every command prints one JSON object with "v": 1; without it, the message as text.
//   state                               { v, workspace, needYou, poller, sections[{ id, items[{ id, status, actions, ... }] }] }
//   queue <ref>...                      s: queue reviews                      } each returns
//   queue-section review|mention|mine   S: queue the section (not stale)      } { v, ok, message,
//   enter <ref>                         Enter: focus the session or start one  }   [url|attach|command|queued],
//   open <ref>                          o: the PR's URL                        }   state }
//   artifact <ref>                      a: the report's URL                    }
//   cleanup <ref>                       x: remove worktree and session (no confirmation here: the front end asks)
//   refresh                             r: poll now, starting the poller if needed
// <ref> is an item id "<ws>/<repo>#<id>", or "<repo>#<id>" in the configured workspace. --host herdr|hc|none
// says where sessions start (default: this process's host). Exit code 0 when ok, 1 when not, 2 on usage.
// Safe to call from another program: no terminal or HERDR_* env needed, any cwd, never prompts, JSON only on stdout.
// The skill finds this file through BKT_PR_REVIEWS_CLI (herdr tabs) or <data>/cli.json.
import * as backend from "./backend.ts";
import { dataDirOf, keyOf, loadConfig, parseKey, paths } from "./config.ts";
import type { Section } from "./derive.ts";
import type { HostKind } from "./sessions.ts";
import { readCache } from "./poll.ts";
import { lockHolder, requestPoll } from "./poller.ts";
import { readReview, type Review, updateReview } from "./reviews.ts";

// --cwd <dir> is accepted and ignored: the state doesn't depend on the directory (UI.md, Layers)
const argv = process.argv.slice(2).filter((x, i, all) => x !== "--cwd" && all[i - 1] !== "--cwd");
const json = argv.includes("--json");
const a = argv.filter((x) => x !== "--json");
const opt = (n: string) => { const i = a.indexOf(n); return i >= 0 ? a[i + 1] : undefined; };
const { config: cfg } = loadConfig();
const P = paths(dataDirOf());
const STATUSES = ["running", "ready", "waiting", "failed", "posted"] as const;

switch (a[0]) {
  case "report": {
    const k = a[1] && parseKey(a[1], cfg.workspace);
    const status = opt("--status") as NonNullable<Review["report"]>["status"];
    if (!k || !STATUSES.includes(status as any)) {
      console.error(`usage: cli.ts report <ws>/<repo>#<id> --status ${STATUSES.join("|")} [--artifact URL] [--message TEXT]`);
      process.exit(2);
    }
    const key = keyOf(k.workspace, k.repo, k.id);
    const artifact = opt("--artifact");
    updateReview(P.reviews, key, (r) => {
      // a session started by hand (not from the panel) still gets a record, so the panel shows its report
      const base: Review = r ?? { key, mode: "review", phase: "started", queuedAt: new Date().toISOString(), promptSent: true };
      return {
        ...base, phase: base.phase === "queued" ? "started" : base.phase,
        report: { status, at: new Date().toISOString(), artifact: artifact ?? base.report?.artifact, message: opt("--message") },
      };
    });
    if (status === "posted") requestPoll();
    console.log(`reported ${key}: ${status}${artifact ? ` (${artifact})` : ""}`);
    break;
  }
  case "show": {
    const k = a[1] && parseKey(a[1], cfg.workspace);
    if (!k) { console.error("usage: cli.ts show <ws>/<repo>#<id>"); process.exit(2); }
    const key = keyOf(k.workspace, k.repo, k.id);
    const pr = readCache(P.cache, cfg.workspace).prs[key];
    console.log(JSON.stringify({ review: readReview(P.reviews, key) ?? null, need: pr?.need ?? null, head: pr?.head ?? null }, null, 2));
    break;
  }
  case "poll": {
    const r = requestPoll();
    console.log(r.started ? `poller started (pid ${r.pid}), polling now` : `poll requested from poller (pid ${r.pid})`);
    break;
  }
  case "status": {
    const c = readCache(P.cache, cfg.workspace);
    const pid = lockHolder();
    console.log(`poller: ${pid ? `running (pid ${pid})` : "not running"}`);
    console.log(`last poll: ${c.lastPoll ?? "never"}; last sweep: ${c.lastSweep ?? "never"}; calls this hour: ${c.calls.count} (${c.calls.hour})`);
    if (c.lastError) console.log(`last error: ${c.lastError.at} ${c.lastError.message}`);
    if (c.deferred) console.log(`waiting for call budget: ${c.deferred} PR(s)`);
    for (const p of Object.values(c.prs).filter((x) => x.need)) console.log(`${p.need!.section.padEnd(8)} ${p.key}  ${p.need!.reason}  ${p.title}`);
    break;
  }
  case "check": {
    const { Bitbucket, bktRunner, findBkt } = await import("./bitbucket.ts");
    const bb = new Bitbucket({ run: bktRunner(cfg.bktEnvFile, findBkt(cfg.bktBin)), budget: 1, calls: { hour: "", count: 0 }, retries: 0 });
    const r = await bb.get("/user", { fields: "display_name" }).then(
      (u: any) => ({ ok: true, message: `bkt works, authenticated as ${u.display_name}` }),
      (e: Error) => ({ ok: false, message: e.message }));
    console.log(json ? JSON.stringify({ v: 1, ...r }) : r.message);
    process.exitCode = r.ok ? 0 : 1;
    break;
  }
  case "state": {
    const st = await backend.state(ctx());
    console.log(json ? JSON.stringify(st) : JSON.stringify(st, null, 2));
    break;
  }
  case "queue": case "queue-section": case "enter": case "open": case "artifact": case "cleanup": case "refresh": {
    const c = ctx();
    const d = await backend.load(c);
    const refs = a.slice(1).filter((x, i, all) => !x.startsWith("--") && all[i - 1] !== "--host");
    const one = () => {
      const key = refs[0] && backend.resolve(c, refs[0]);
      if (!key) usage(`${a[0]} <ws>/<repo>#<id>`);
      return key!;
    };
    let r: backend.Result;
    switch (a[0]) {
      case "queue": {
        const keys = refs.map((x) => backend.resolve(c, x));
        if (!keys.length || keys.some((k) => !k)) usage("queue <ref>...");
        r = backend.queue(c, d, keys as string[]);
        break;
      }
      case "queue-section":
        if (!["review", "mention", "mine"].includes(refs[0])) usage("queue-section review|mention|mine");
        r = backend.queueSection(c, d, refs[0] as Section);
        break;
      case "enter": r = await backend.enter(c, d, one()); break;
      case "open": r = backend.openPr(d, one()); break;
      case "artifact": r = backend.artifact(d, one()); break;
      case "cleanup": r = await backend.cleanup(c, d, one()); break;
      default: r = backend.refresh(c);
    }
    if (json) console.log(JSON.stringify({ v: 1, ...r, state: await backend.state(c) }));
    else console.log(r.message);
    process.exitCode = r.ok ? 0 : 1;
    break;
  }
  default:
    usage("report|show|poll|status|check|state|queue|queue-section|enter|open|artifact|cleanup|refresh (see the header of cli.ts)");
}

function ctx() {
  const host = opt("--host");
  if (host && !["herdr", "hc", "none"].includes(host)) usage("--host herdr|hc|none");
  return backend.context({ cfg, host: host as HostKind | undefined });
}
function usage(u: string): never {
  if (json) console.log(JSON.stringify({ v: 1, ok: false, message: `usage: cli.ts ${u}` }));
  else console.error(`usage: cli.ts ${u}`);
  process.exit(2);
}
