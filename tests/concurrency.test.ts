import { describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { openDb } from "../src/db.js";
import { CommunityBridgeService } from "../src/service.js";
import { baseRequest, freshDbPath } from "./helpers/fixture.js";

const ROOT = resolve(import.meta.dirname, "..");

function runWorker(dbPath: string, requestId: string): Promise<{ requestId: string; ok: boolean; code?: string }> {
  return new Promise((res, rej) => {
    const child = spawn(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", "--import", "tsx", resolve(ROOT, "tests/helpers/approve-worker.ts"), dbPath, requestId],
      { cwd: ROOT, stdio: ["ignore", "pipe", "inherit"] },
    );
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.on("error", rej);
    child.on("close", () => res(JSON.parse(out)));
  });
}

describe("competing approvals (R11)", () => {
  it("separate processes racing to approve against one fund never overspend it", async () => {
    const dbPath = freshDbPath();
    const db = openDb(dbPath);
    const cw = new CommunityBridgeService(db, "bridge-caseworker");
    // Utility fund has $2,500. Ten $400 requests = $4,000 demanded; at most 6 fit ($2,400).
    const ids = Array.from({ length: 10 }, () =>
      cw.createRequest({ ...baseRequest, fund_id: "fund-bridge-utilities", purpose: "utilities", amount_cents: 40_000 }).request.id,
    );
    const results = await Promise.all(ids.map((id) => runWorker(dbPath, id)));
    const ok = results.filter((r) => r.ok);
    const failed = results.filter((r) => !r.ok);
    expect(ok).toHaveLength(6);
    expect(failed.every((r) => r.code === "INSUFFICIENT_FUNDS")).toBe(true);

    const fund = cw.getFundingSummary({ fund_id: "fund-bridge-utilities" }).funds[0]!;
    expect(fund.committed_cents).toBe(240_000);
    expect(fund.available_cents).toBe(10_000);
    // Stored total agrees with the sum of approved requests.
    const approved = cw.listRequests({ status: "Approved" }).requests;
    expect(approved.reduce((s, r) => s + r.amount_cents, 0)).toBe(fund.committed_cents);
  });

  it("separate processes racing to approve the SAME request reserve it only once", async () => {
    const dbPath = freshDbPath();
    const db = openDb(dbPath);
    const cw = new CommunityBridgeService(db, "bridge-caseworker");
    const id = cw.createRequest(baseRequest).request.id;
    const results = await Promise.all(Array.from({ length: 6 }, () => runWorker(dbPath, id)));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok).every((r) => r.code === "INVALID_STATE")).toBe(true);
    expect(cw.getFundingSummary({ fund_id: "fund-bridge-rent" }).funds[0]!.committed_cents).toBe(30_000);
  });
});
