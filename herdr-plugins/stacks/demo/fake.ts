// A pretend machine for the demo, so every key can be pressed without touching a real stack. One file, three
// roles, all reading and writing DIR/containers.json:
//   node demo/fake.ts serve DIR           Docker Engine API on DIR/docker.sock (what the panel reads); exits
//                                         after 30 minutes without a request, or when DIR goes away
//   node demo/fake.ts docker DIR ARGS     stands in for `docker compose -p NAME stop|down`
//   node demo/fake.ts herdr DIR ARGS      stands in for `herdr pane list` (who is still there) and
//                                         `herdr notification show`; nothing else
// The real docker and the real herdr are never called from here.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

export interface DemoContainer { id: string; project: string; service: string; state: "running" | "exited"; started: string; memory: number; working_dir: string }
const [role, dir, ...rest] = process.argv.slice(2);
if (!role || !dir) { console.error("usage: fake.ts serve|docker|herdr DIR ..."); process.exit(2); }
const file = join(dir, "containers.json");
const load = (): DemoContainer[] => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : []);
const save = (c: DemoContainer[]) => writeFileSync(file, JSON.stringify(c, null, 2));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

if (role === "serve") {
  const socket = join(dir, "docker.sock");
  rmSync(socket, { force: true });
  let last = Date.now();
  const server = createServer((req, res) => {
    last = Date.now();
    const url = new URL(req.url!, "http://docker");
    const send = (code: number, body: unknown) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    const all = load();
    if (url.pathname === "/containers/json") return send(200, all.map((x) => ({
      Id: x.id, State: x.state,
      Labels: { "com.docker.compose.project": x.project, "com.docker.compose.service": x.service, "com.docker.compose.project.working_dir": x.working_dir },
    })));
    const m = url.pathname.match(/^\/containers\/([^/]+)\/(json|stats)$/);
    const x = m && all.find((y) => y.id === m[1]);
    if (!x) return send(404, { message: "no such container" });
    if (m![2] === "json") return send(200, { Id: x.id, State: { Status: x.state, StartedAt: x.started } });
    return send(200, { memory_stats: x.state === "running" ? { usage: x.memory, stats: { inactive_file: 0 } } : {} });
  });
  server.listen(socket, () => writeFileSync(join(dir, "docker.pid"), `${process.pid}\n`));
  setInterval(() => {
    if (!existsSync(dir) || Date.now() - last > 30 * 60_000) { server.close(); rmSync(socket, { force: true }); process.exit(0); }
  }, 10_000).unref();
} else if (role === "docker") {
  // compose -p NAME stop|down: takes a moment, like the real one, so the row shows it in progress
  const p = rest.indexOf("-p"), name = rest[p + 1], action = rest[p + 2];
  if (rest[0] !== "compose" || p < 0 || !["stop", "down"].includes(action)) { console.error(`demo docker: only "compose -p NAME stop|down" (got: ${rest.join(" ")})`); process.exit(1); }
  await sleep(2000);
  const all = load();
  if (!all.some((x) => x.project === name)) { console.error(`Error response from daemon: no such project: ${name}`); process.exit(1); }
  save(action === "down" ? all.filter((x) => x.project !== name) : all.map((x) => (x.project === name ? { ...x, state: "exited" } : x)));
} else if (role === "herdr") {
  const panes = join(dir, "panes.json");
  if (rest[0] === "pane" && rest[1] === "list") process.stdout.write(readFileSync(panes, "utf8"));
  else if (rest[0] === "notification") process.stdout.write('{"id":"demo","result":{}}\n');
  else { process.stdout.write(`{"id":"demo","error":{"code":"demo","message":"the demo's herdr only lists panes"}}\n`); process.exit(1); }
} else { console.error(`fake.ts: unknown role ${role}`); process.exit(2); }
