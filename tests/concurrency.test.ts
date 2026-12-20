import { describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { resolve } from "node:path";
import { openDb } from "../src/db.js";
import { CommunityBridgeService } from "../src/service.js";
import { baseRequest, freshDbPath } from "./helpers/fixture.js";

const ROOT = resolve(import.meta.dirname, "..");

type Job = { action: "approve" | "reject" | "pay" | "create"; arg: string };
type Result = { action: Job["action"]; ok: boolean; firedAt: number; code?: string; id?: string; replayed?: boolean };

/**
 * Start one OS process per job (each with its own SQLite connection), wait until all of them
 * are ready, then release them together so their transactions genuinely overlap.
 * Returns each result and the spread between the first and last worker starting its action.
 */
async function race(dbPath: string, jobs: Job[]): Promise<{ results: Result[]; spreadMs: number }> {
  const workers = jobs.map((job) => {
    const child = spawn(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", "--import", "tsx", resolve(ROOT, "tests/helpers/race-worker.ts"), dbPath, job.action, job.arg],
      { cwd: ROOT, stdio: ["pipe", "pipe", "inherit"] },
    );
    return { child, lines: createInterface({ input: child.stdout })[Symbol.asyncIterator]() };
  });
  for (const w of workers) {
    const first = await w.lines.next();
    if (first.value !== "ready") throw new Error(`worker did not start: ${String(first.value)}`);
  }
  for (const w of workers) w.child.stdin.end("go\n"); // release everyone at once
  const results = await Promise.all(workers.map(async (w) => JSON.parse(String((await w.lines.next()).value)) as Result));
  const fired = results.map((r) => r.firedAt);
  return { results, spreadMs: Math.max(...fired) - Math.min(...fired) };
}

const RACE_WINDOW_MS = 250; // all workers must start within this window, or the test isn't really racing

describe("races between separate processes (R11, R12)", () => {
  it("competing approvals against one fund never overspend it", async () => {
    const dbPath = freshDbPath();
    const cw = new CommunityBridgeService(openDb(dbPath), "bridge-caseworker");
    // Utility fund has $2,500. Ten $400 requests = $4,000 demanded; at most 6 fit ($2,400).
    const ids = Array.from({ length: 10 }, () =>
      cw.createRequest({ ...baseRequest, fund_id: "fund-bridge-utilities", purpose: "utilities", amount_cents: 40_000 }).request.id,
    );
    const { results, spreadMs } = await race(dbPath, ids.map((id) => ({ action: "approve", arg: id })));
    expect(spreadMs).toBeLessThan(RACE_WINDOW_MS);
    expect(results.filter((r) => r.ok)).toHaveLength(6);
    expect(results.filter((r) => !r.ok).every((r) => r.code === "INSUFFICIENT_FUNDS")).toBe(true);

    const fund = cw.getFundingSummary({ fund_id: "fund-bridge-utilities" }).funds[0]!;
    expect(fund.committed_cents).toBe(240_000);
    expect(fund.available_cents).toBe(10_000);
    // The stored total agrees with the sum of approved requests (no lost updates).
    const approved = cw.listRequests({ status: "Approved" }).requests;
    expect(approved.reduce((s, r) => s + r.amount_cents, 0)).toBe(fund.committed_cents);
  });

  it("the same request approved by several processes at once is reserved only once", async () => {
    const dbPath = freshDbPath();
    const cw = new CommunityBridgeService(openDb(dbPath), "bridge-caseworker");
    const id = cw.createRequest(baseRequest).request.id;
    const { results, spreadMs } = await race(dbPath, Array.from({ length: 6 }, () => ({ action: "approve" as const, arg: id })));
    expect(spreadMs).toBeLessThan(RACE_WINDOW_MS);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok).every((r) => r.code === "INVALID_STATE")).toBe(true);
    expect(cw.getFundingSummary({ fund_id: "fund-bridge-rent" }).funds[0]!.committed_cents).toBe(30_000);
  });

  it("approve and reject racing on one request: exactly one wins and the money matches it", async () => {
    const dbPath = freshDbPath();
    const cw = new CommunityBridgeService(openDb(dbPath), "bridge-caseworker");
    const id = cw.createRequest(baseRequest).request.id;
    const jobs: Job[] = [0, 1, 2, 3, 4, 5].map((i) => ({ action: i % 2 === 0 ? "approve" : "reject", arg: id }));
    const { results, spreadMs } = await race(dbPath, jobs);
    expect(spreadMs).toBeLessThan(RACE_WINDOW_MS);
    const winners = results.filter((r) => r.ok);
    expect(winners).toHaveLength(1);
    expect(results.filter((r) => !r.ok).every((r) => r.code === "INVALID_STATE")).toBe(true);
    const { request } = cw.getRequest({ request_id: id });
    const fund = cw.getFundingSummary({ fund_id: "fund-bridge-rent" }).funds[0]!;
    if (winners[0]!.action === "approve") {
      expect(request.status).toBe("Approved");
      expect(fund.committed_cents).toBe(30_000);
    } else {
      expect(request.status).toBe("Rejected");
      expect(fund.committed_cents).toBe(0);
    }
  });

  it("a payment recorded by several processes at once is applied once", async () => {
    const dbPath = freshDbPath();
    const db = openDb(dbPath);
    const id = new CommunityBridgeService(db, "bridge-caseworker").createRequest(baseRequest).request.id;
    new CommunityBridgeService(db, "bridge-manager").approveRequest({ request_id: id });
    const { results, spreadMs } = await race(dbPath, Array.from({ length: 6 }, () => ({ action: "pay" as const, arg: id })));
    expect(spreadMs).toBeLessThan(RACE_WINDOW_MS);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok).every((r) => r.code === "INVALID_STATE")).toBe(true);
    const fund = new CommunityBridgeService(db, "bridge-finance").getFundingSummary({ fund_id: "fund-bridge-rent" }).funds[0]!;
    expect(fund).toMatchObject({ committed_cents: 0, paid_cents: 30_000, available_cents: 970_000 });
  });

  it("simultaneous creates with one client_request_id make exactly one request", async () => {
    const dbPath = freshDbPath();
    const { results, spreadMs } = await race(dbPath, Array.from({ length: 6 }, () => ({ action: "create" as const, arg: "retry-key-1" })));
    expect(spreadMs).toBeLessThan(RACE_WINDOW_MS);
    expect(results.every((r) => r.ok)).toBe(true);
    expect(results.filter((r) => !r.replayed)).toHaveLength(1);
    expect(new Set(results.map((r) => r.id)).size).toBe(1);
    expect(new CommunityBridgeService(openDb(dbPath), "bridge-caseworker").listRequests({}).requests).toHaveLength(1);
  });

  it("a write that cannot get the lock in time fails as BUSY, changes nothing, and works on retry", () => {
    const dbPath = freshDbPath();
    const db = openDb(dbPath);
    const id = new CommunityBridgeService(db, "bridge-caseworker").createRequest(baseRequest).request.id;
    const pm = new CommunityBridgeService(db, "bridge-manager");
    const state = () => [db.prepare("SELECT * FROM funds ORDER BY id").all(), db.prepare("SELECT status FROM assistance_requests").all()];
    const before = state();

    const other = openDb(dbPath); // another process's connection, holding the write lock
    other.exec("BEGIN IMMEDIATE");
    db.exec("PRAGMA busy_timeout = 50"); // wait 50 ms instead of 5 s so the test stays fast
    let err: unknown;
    try {
      pm.approveRequest({ request_id: id });
    } catch (e) {
      err = e;
    }
    expect(err).toMatchObject({ code: "BUSY", details: { retryable: true } });
    other.exec("ROLLBACK");
    expect(state()).toEqual(before);

    expect(pm.approveRequest({ request_id: id }).request.status).toBe("Approved");
  });
});
