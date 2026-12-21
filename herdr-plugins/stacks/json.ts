// The stacks CLI, in the envelope all my plugins share (herdr-plugins/UI.md, Layers), so the desktop app mod
// and the terminal view drive the same backend:
//   stacks state [--json]              { v, title, summary, running, total_memory, memory, hosts, errors,
//                                        sections[{ id, title, count, summary, folded, empty?, items[{ id, status, actions, ... }] }] }
//   stacks stop <id>... --json         s: docker compose -p <id> stop                  } each returns
//   stacks down <id>... --json         d: docker compose -p <id> down (never -v)       } { v, ok, message, state }
//   stacks keep <id>... --json         x: no orphan for this start of the stack        }
//   stacks stop-orphans --json         S: stop every orphan                            }
//   stacks keep-orphans --json         X: keep every orphan                            }
//   stacks orphans --new --json        orphans nobody was told about yet; marks them told. Adds `orphans: [ids]`
//   stacks orphans --json              all orphans, marks nothing
// Item ids are compose project names. "focus" is front-end only: go to the item's `focus` user.
// Exit code 0 when ok, 1 when not, 2 on usage errors. Nothing asks for confirmation; front ends do.
// Without --json, actions print their message and state prints indented JSON.
import { act, type ActionResult, JSON_VERSION, loadState, orphanIds, orphansNew } from "./app.ts";
import type { Env } from "./format.ts";

export const COMMANDS = ["state", "stop", "down", "keep", "stop-orphans", "keep-orphans", "orphans"];

export async function runJson(argv: string[], env: Env = process.env): Promise<{ out: object; code: number }> {
  const pos = argv.filter((a) => !a.startsWith("--"));
  const [cmd = "state", ...ids] = pos;
  const usage = (m: string) => ({ out: { v: JSON_VERSION, ok: false, message: `usage: stacks ${m}` }, code: 2 });
  const reply = (r: ActionResult, extra: object = {}) => ({ out: { v: JSON_VERSION, ok: r.ok, message: r.message, ...extra, state: r.state }, code: r.ok ? 0 : 1 });
  switch (cmd) {
    case "state": return { out: await loadState(env), code: 0 };
    case "stop": case "down": case "keep":
      if (!ids.length) return usage(`${cmd} <id>...: needs a stack id (its compose project name)`);
      return reply(await act(cmd, ids, env));
    case "stop-orphans": case "keep-orphans": {
      const all = orphanIds(await loadState(env));
      if (!all.length) return reply({ ok: false, message: "no orphans", state: await loadState(env) });
      return reply(await act(cmd === "stop-orphans" ? "stop" : "keep", all, env));
    }
    case "orphans": {
      if (argv.includes("--new")) {
        const r = await orphansNew(env);
        return reply({ ok: true, message: r.ids.length ? `${r.ids.length} new: ${r.ids.join(", ")}` : "no new orphans", state: r.state }, { orphans: r.ids });
      }
      const state = await loadState(env);
      const all = orphanIds(state);
      return reply({ ok: true, message: all.length ? `${all.length}: ${all.join(", ")}` : "no orphans", state }, { orphans: all });
    }
    default:
      return usage(`unknown command: ${cmd} (${COMMANDS.join(", ")})`);
  }
}

/** Prints the result the way the CLI does; returns the exit code. */
export function print(r: { out: object; code: number }, json: boolean, isState: boolean) {
  const o = r.out as { message?: string };
  if (json) process.stdout.write(JSON.stringify(r.out) + "\n");
  else if (isState && r.code === 0) process.stdout.write(JSON.stringify(r.out, null, 2) + "\n");
  else (r.code === 0 ? process.stdout : process.stderr).write(`${o.message}\n`);
  return r.code;
}
