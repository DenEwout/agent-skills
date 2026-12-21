// Synthetic Bitbucket data for tests: made-up repos and people, same shapes as the live API.
export const ME = { uuid: "{me-uuid}", account_id: "557058:me", display_name: "Me Myself" };
export const ANN = { uuid: "{ann-uuid}", account_id: "557058:ann", display_name: "Ann Author" };
export const BOB = { uuid: "{bob-uuid}", account_id: "557058:bob", display_name: "Bob Reviewer" };

export const update = (date: string, hash: string, author = ANN) => ({ update: { date, author, source: { commit: { hash } }, state: "OPEN" } });
export const comment = (created_on: string, user: any, raw: string, deleted = false) =>
  ({ comment: { created_on, user, deleted, content: { raw, html: "", markup: "markdown" } } });
export const approval = (date: string, user: any) => ({ approval: { date, user } });
export const changes = (date: string, user: any) => ({ changes_requested: { date, user } });

export function prValue(o: { id: number; repo: string; author?: any; reviewers?: any[]; updated_on?: string; head?: string; title?: string; created_on?: string }) {
  return {
    id: o.id, title: o.title ?? `PR ${o.id}`, created_on: o.created_on ?? "2026-12-01T10:00:00+00:00",
    updated_on: o.updated_on ?? "2026-12-18T10:00:00+00:00", draft: false,
    author: o.author ?? ANN, reviewers: (o.reviewers ?? []).map((r) => ({ uuid: r.uuid })),
    source: { branch: { name: `feature/x-${o.id}` }, commit: { hash: o.head ?? "aaaaaaaaaaaa" } },
    destination: { branch: { name: "main" }, repository: { full_name: `acme/${o.repo}` } },
    links: { html: { href: `https://bitbucket.org/acme/${o.repo}/pull-requests/${o.id}` } },
  };
}

/**
 * A fake `bkt` runner: routes on the API path in args, records every call, and can fail on demand.
 * `routes` maps a path (exact, or a RegExp source) to a response object or a function of the params.
 */
export function fakeBkt(routes: Record<string, any>, opts: { fail?: (path: string) => string | undefined } = {}) {
  const calls: { path: string; params: Record<string, string>; method: string }[] = [];
  const run = async (args: string[]) => {
    const path = args[1];
    const params: Record<string, string> = {};
    for (let i = 0; i < args.length; i++) if (args[i] === "-P") { const [k, ...v] = args[i + 1].split("="); params[k] = v.join("="); }
    const method = args[args.indexOf("-X") + 1];
    calls.push({ path, params, method });
    const f = opts.fail?.(path);
    if (f) throw new Error(f);
    const key = Object.keys(routes).find((k) => k === path || new RegExp(`^${k}$`).test(path));
    if (!key) throw new Error(`404 no route for ${path}`);
    const r = routes[key];
    return JSON.stringify(typeof r === "function" ? r(params, path) : r);
  };
  return { run, calls };
}
