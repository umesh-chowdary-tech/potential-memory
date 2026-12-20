// Benchmark: how fast the server is and where it stops scaling. Not part of the test suite, and the
// numbers depend on the machine and its disk, so run it where you want numbers: `npm run bench`.
// Each scenario uses its own throwaway database in the OS temp folder; data/ is never touched.
//
//   writes      one process: create, approve, pay in a loop (the single-writer ceiling)
//   contention  1 to 8 processes approving at the same moment, on one fund and on separate funds
//   mcp         stdio round trips through the real MCP server, one client
//   http        concurrent clients against HTTP mode (the server runs as a child process)
//   reads       list and summary latency once a nonprofit has 100,000 requests
//
// Usage: npm run bench [-- writes|contention|mcp|http|reads]
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { openDb, type Db } from "../src/db.js";
import { resetDatabase } from "../src/seed.js";
import { CommunityBridgeService } from "../src/service.js";
import { call, connectAs, PROJECT_ROOT } from "./mcp-client.js";

process.env.LOG_SILENT = "1";
const NODE_ARGS = ["--disable-warning=ExperimentalWarning", "--import", "tsx"];
const now = () => performance.now();

// ---------- helpers ----------

function tempDb(): string {
  const path = join(mkdtempSync(join(tmpdir(), "cb-bench-")), "bench.db");
  resetDatabase(path);
  // Benchmarks must never run out of money, so give every fund a huge allocation in this throwaway copy.
  const db = openDb(path);
  db.exec("UPDATE funds SET allocation_cents = 1000000000000");
  db.close();
  return path;
}

const svc = (db: Db, staffId: string) => new CommunityBridgeService(db, staffId);

function request(fundId = "fund-bridge-rent") {
  return { participant_id: "par-bridge-001", fund_id: fundId, purpose: "rent" as const, description: "Bench", amount_cents: 100 };
}
// The same request as MCP tool arguments: amounts cross the protocol as dollar strings.
const toolArgs = { participant_id: "par-bridge-001", fund_id: "fund-bridge-rent", purpose: "rent", description: "Bench", amount: "1.00" };

function stats(ms: number[]) {
  const s = [...ms].sort((a, b) => a - b);
  const at = (p: number) => s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] ?? 0;
  return { n: s.length, p50: at(50), p99: at(99), max: s[s.length - 1] ?? 0 };
}

const f = (ms: number) => (ms < 10 ? ms.toFixed(2) : ms.toFixed(0)).padStart(6);
const rate = (n: number, ms: number) => Math.round((n / ms) * 1000).toLocaleString("en-US").padStart(7);

function row(label: string, n: number, totalMs: number, lat: number[], extra = "") {
  const s = stats(lat);
  console.log(`  ${label.padEnd(46)} ${rate(n, totalMs)}/s   p50 ${f(s.p50)} ms   p99 ${f(s.p99)} ms   max ${f(s.max)} ms${extra}`);
}

/** CPU time (ms) used so far by a process, from /proc. Linux only; undefined elsewhere. */
function cpuMs(pid: number): number | undefined {
  try {
    const fields = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]!.split(" ");
    return ((Number(fields[11]) + Number(fields[12])) * 1000) / 100; // utime + stime, in 100 Hz ticks
  } catch {
    return undefined;
  }
}

// ---------- writes: one process ----------

function benchWrites(n = 2000) {
  console.log(`\nwrites: one process, ${n} requests each created, approved and paid (every write is its own transaction)`);
  const db = openDb(tempDb());
  const [cw, pm, fin] = [svc(db, "bridge-caseworker"), svc(db, "bridge-manager"), svc(db, "bridge-finance")];
  const lat = { create: [] as number[], approve: [] as number[], pay: [] as number[] };
  const start = now();
  for (let i = 0; i < n; i++) {
    let t = now();
    const id = cw.createRequest(request()).request.id;
    lat.create.push(now() - t);
    t = now();
    pm.approveRequest({ request_id: id });
    lat.approve.push(now() - t);
    t = now();
    fin.recordPayment({ request_id: id });
    lat.pay.push(now() - t);
  }
  const total = now() - start;
  row("all writes (3 per request)", 3 * n, total, [...lat.create, ...lat.approve, ...lat.pay]);
  for (const [k, v] of Object.entries(lat)) row(k, v.length, v.reduce((a, b) => a + b, 0), v);
  db.close();
}

// ---------- contention: several processes, one database file ----------

type WorkerResult = { lat: number[]; errors: Record<string, number>; start: number; end: number };

/** Worker process: approve the given requests one after another once the parent says "go". */
function contentionWorker(dbPath: string, idsFile: string) {
  const ids = JSON.parse(readFileSync(idsFile, "utf8")) as string[];
  const db = openDb(dbPath);
  const pm = svc(db, "bridge-manager");
  createInterface({ input: process.stdin }).once("line", () => {
    const out: WorkerResult = { lat: [], errors: {}, start: performance.timeOrigin + now(), end: 0 };
    for (const id of ids) {
      const t = now();
      try {
        pm.approveRequest({ request_id: id });
        out.lat.push(now() - t);
      } catch (e: any) {
        out.errors[e.code ?? "OTHER"] = (out.errors[e.code ?? "OTHER"] ?? 0) + 1;
      }
    }
    out.end = performance.timeOrigin + now();
    process.stdout.write(JSON.stringify(out) + "\n", () => {
      db.close();
      process.exit(0);
    });
  });
  process.stdout.write("ready\n");
}

async function runContention(procs: number, perProc: number, separateFunds: boolean) {
  const path = tempDb();
  const db = openDb(path);
  const cw = svc(db, "bridge-caseworker");
  const files: string[] = [];
  for (let p = 0; p < procs; p++) {
    let fundId = "fund-bridge-rent";
    if (separateFunds) {
      fundId = `fund-bench-${p}`;
      db.prepare("INSERT INTO funds (id, nonprofit_id, name, allocation_cents) VALUES (?, 'np-bridge', ?, 1000000000000)").run(fundId, fundId);
    }
    const ids = Array.from({ length: perProc }, () => cw.createRequest(request(fundId)).request.id);
    const file = join(path, "..", `ids-${p}.json`);
    writeFileSync(file, JSON.stringify(ids));
    files.push(file);
  }
  db.close();

  const children = files.map((file) =>
    spawn(process.execPath, [...NODE_ARGS, resolve(PROJECT_ROOT, "scripts/bench.ts"), "--worker", path, file], {
      cwd: PROJECT_ROOT,
      env: { ...process.env, LOG_SILENT: "1" },
      stdio: ["pipe", "pipe", "inherit"],
    }),
  );
  const lines = children.map((c) => createInterface({ input: c.stdout! })[Symbol.asyncIterator]());
  for (const l of lines) await l.next(); // every worker is ready
  for (const c of children) c.stdin!.end("go\n"); // release them together
  const results = (await Promise.all(lines.map((l) => l.next()))).map((r) => JSON.parse(r.value as string) as WorkerResult);

  const lat = results.flatMap((r) => r.lat);
  const errors: Record<string, number> = {};
  for (const r of results) for (const [k, v] of Object.entries(r.errors)) errors[k] = (errors[k] ?? 0) + v;
  const wall = Math.max(...results.map((r) => r.end)) - Math.min(...results.map((r) => r.start));
  const err = Object.keys(errors).length ? `   errors ${JSON.stringify(errors)}` : "";

  // Sanity check: every approval reserved exactly its amount, nothing lost or doubled.
  const check = openDb(path);
  const committed = (check.prepare("SELECT SUM(committed_cents) AS c FROM funds").get() as { c: number }).c;
  const approved = (check.prepare("SELECT SUM(amount_cents) AS s FROM assistance_requests WHERE status = 'Approved'").get() as { s: number }).s;
  check.close();
  const label = `${procs} process${procs > 1 ? "es" : ""}, ${separateFunds ? "own fund each" : "one shared fund"}`;
  row(label, lat.length, wall, lat, `${err}${committed === approved ? "" : "   TOTALS MISMATCH"}`);
}

async function benchContention() {
  const per = Number(process.env.BENCH_PER_PROCESS ?? 1000);
  console.log(`\ncontention: N processes approve ${per} requests each, all released at the same moment`);
  for (const p of [1, 2, 4, 8, 16]) await runContention(p, per, false);
  await runContention(8, per, true);
}

// ---------- mcp: stdio round trips ----------

async function benchMcp(n = 500) {
  console.log(`\nmcp: one stdio client, ${n} sequential calls per tool (includes JSON-RPC, schema validation, the pipe)`);
  const path = tempDb();
  const cw = await connectAs("bridge-caseworker", path);
  const pm = await connectAs("bridge-manager", path);
  for (let i = 0; i < 50; i++) await call(pm, "get_funding_summary"); // warm up
  const timed = async (label: string, fn: (i: number) => Promise<unknown>) => {
    const lat: number[] = [];
    const start = now();
    for (let i = 0; i < n; i++) {
      const t = now();
      await fn(i);
      lat.push(now() - t);
    }
    row(label, n, now() - start, lat);
  };
  const ids: string[] = [];
  await timed("get_funding_summary", () => call(pm, "get_funding_summary"));
  await timed("create_assistance_request", async () => {
    const r = await call(cw, "create_assistance_request", toolArgs);
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    ids.push(r.data.request.id);
  });
  await timed("approve_request", async (i) => {
    const r = await call(pm, "approve_request", { request_id: ids[i] });
    if (!r.ok) throw new Error(JSON.stringify(r.error));
  });
  await cw.close();
  await pm.close();
}

// ---------- http: concurrent clients ----------

async function benchHttp(seconds = 4) {
  console.log(`\nhttp: concurrent clients for ${seconds} s per row; the server is one Node process (stateless, one MCP server per request)`);
  const path = tempDb();
  const keyCw = randomBytes(24).toString("base64url");
  const keyPm = randomBytes(24).toString("base64url");
  const port = 20000 + Math.floor(Math.random() * 30000);
  const server: ChildProcess = spawn(process.execPath, [...NODE_ARGS, resolve(PROJECT_ROOT, "src/http.ts")], {
    cwd: PROJECT_ROOT,
    env: {
      ...process.env,
      LOG_SILENT: "1",
      PORT: String(port),
      COMMUNITY_BRIDGE_DB: path,
      MCP_ACCESS_KEYS: JSON.stringify({ [keyCw]: "bridge-caseworker", [keyPm]: "bridge-manager" }),
    },
    stdio: "inherit",
  });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i++) {
    try {
      if ((await fetch(`${base}/healthz`)).ok) break;
    } catch {}
    if (i > 100) throw new Error("HTTP server did not start");
    await new Promise((r) => setTimeout(r, 100));
  }

  let rpcId = 0;
  const post = async (key: string, name: string, args: Record<string, unknown>) => {
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
    });
    const body = (await res.json()) as { result?: { isError?: boolean } };
    if (res.status !== 200 || !body.result || body.result.isError) throw new Error(`HTTP ${res.status}`);
  };

  const load = async (label: string, clients: number, fn: () => Promise<void>) => {
    const lat: number[] = [];
    let errors = 0;
    const cpu0 = cpuMs(server.pid!);
    const start = now();
    const end = start + seconds * 1000;
    await Promise.all(
      Array.from({ length: clients }, async () => {
        while (now() < end) {
          const t = now();
          try {
            await fn();
            lat.push(now() - t);
          } catch {
            errors++;
          }
        }
      }),
    );
    const wall = now() - start;
    const cpu1 = cpuMs(server.pid!);
    const cpu = cpu0 !== undefined && cpu1 !== undefined ? `   server CPU ${Math.round(((cpu1 - cpu0) / wall) * 100)}%` : "";
    row(`${label}, ${clients} client${clients > 1 ? "s" : ""}`, lat.length, wall, lat, `${cpu}${errors ? `   errors ${errors}` : ""}`);
  };

  for (let i = 0; i < 50; i++) await post(keyPm, "get_funding_summary", {}); // warm up
  for (const c of [1, 10, 50]) await load("read (get_funding_summary)", c, () => post(keyPm, "get_funding_summary", {}));
  for (const c of [1, 10, 50])
    await load("write (create_assistance_request)", c, () =>
      post(keyCw, "create_assistance_request", toolArgs),
    );
  server.kill();
}

// ---------- reads: latency with a lot of data ----------

function benchReads(total = 100_000, n = 200) {
  console.log(`\nreads: one nonprofit with ${total.toLocaleString("en-US")} requests (half Pending), ${n} calls each`);
  const db = openDb(tempDb());
  const insert = db.prepare(
    `INSERT INTO assistance_requests (id, nonprofit_id, participant_id, fund_id, purpose, description, amount_cents, status, created_by, created_at)
     VALUES (?, 'np-bridge', 'par-bridge-001', ?, 'rent', 'Bench', 100, ?, 'bridge-caseworker', ?)`,
  );
  const t0 = Date.parse("2026-01-01T00:00:00Z");
  db.exec("BEGIN");
  // Pending and Rejected rows do not touch fund totals, so the stored totals stay consistent.
  for (let i = 0; i < total; i++)
    insert.run(`req-bench-${i}`, i % 2 ? "fund-bridge-rent" : "fund-bridge-utilities", i % 2 ? "Pending" : "Rejected", new Date(t0 + i * 1000).toISOString());
  db.exec("COMMIT");
  db.exec("ANALYZE");
  const pm = svc(db, "bridge-manager");
  const timed = (label: string, fn: (i: number) => unknown, extra = "") => {
    const lat: number[] = [];
    const start = now();
    for (let i = 0; i < n; i++) {
      const t = now();
      fn(i);
      lat.push(now() - t);
    }
    row(label, n, now() - start, lat, extra);
  };
  const size = (o: unknown) => `   result ${Math.round(JSON.stringify(o).length / 1024)} KB`;
  timed("get_request (by id)", (i) => pm.getRequest({ request_id: `req-bench-${(i * 7919) % total}` }));
  timed("get_funding_summary", () => pm.getFundingSummary({}));
  timed("list_requests (newest 50)", () => pm.listRequests({}), size(pm.listRequests({})));
  timed("list_requests (Pending, newest 50)", () => pm.listRequests({ status: "Pending" }));
  timed("list_requests (newest 200)", () => pm.listRequests({ limit: 200 }), size(pm.listRequests({ limit: 200 })));
  db.close();
}

// ---------- main ----------

async function main() {
  if (process.argv[2] === "--worker") return contentionWorker(process.argv[3]!, process.argv[4]!);
  const only = process.argv[2];
  const all: Record<string, () => unknown> = { writes: benchWrites, contention: benchContention, mcp: benchMcp, http: benchHttp, reads: benchReads };
  if (only && !all[only]) throw new Error(`unknown scenario "${only}"; use one of ${Object.keys(all).join(", ")}`);
  console.log(`Node ${process.version} on ${process.platform}/${process.arch}. Latencies are per call.`);
  for (const [name, fn] of Object.entries(all)) if (!only || only === name) await fn();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
