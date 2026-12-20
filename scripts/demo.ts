// Reproducible MCP client demo (no language model involved).
// Starts the stdio server once per fixture identity, then walks the brief's flow:
// discover tools -> create -> approve -> pay -> funding summary, plus the guardrails
// (wrong role, repeat approval, payment retry, overspend, other nonprofit).
// Usage: npm run db:reset && npm run demo        (DEMO_VERBOSE=1 also prints raw results)
import { defaultDbPath } from "../src/db.js";
import { call, connectAs } from "./mcp-client.js";

const db = defaultDbPath();
const verbose = !!process.env.DEMO_VERBOSE;
let step = 0;
let checks = 0;

const heading = (who: string, what: string) => console.log(`\n${++step}. [${who}] ${what}`);
const line = (text: string) => console.log(`   ${text}`);
const raw = (v: unknown) => {
  if (verbose) console.log(JSON.stringify(v, null, 2).split("\n").map((l) => `     ${l}`).join("\n"));
};
const fundLine = (f: any) =>
  `${f.name}: allocation $${f.allocation_usd} | committed $${f.committed_usd} | paid $${f.paid_usd} | available $${f.available_usd}`;

function expectOk(r: { ok: boolean; data?: any; error?: any }): any {
  if (!r.ok) throw new Error(`Unexpected failure: ${JSON.stringify(r.error)}`);
  checks++;
  raw(r.data);
  return r.data;
}
function expectRefused(r: { ok: boolean; error?: any }, code: string) {
  if (r.ok || r.error.code !== code) throw new Error(`Expected ${code}, got ${JSON.stringify(r.ok ? "success" : r.error)}`);
  checks++;
  line(`refused as expected -> ${r.error.code}: ${r.error.message}`);
}
function expectEqual(actual: unknown, expected: unknown, what: string) {
  if (actual !== expected) throw new Error(`${what}: expected ${expected}, got ${actual}`);
  checks++;
}

type Client = Awaited<ReturnType<typeof connectAs>>;
let clients: [Client, Client, Client, Client];
try {
  clients = await Promise.all([
    connectAs("bridge-caseworker", db),
    connectAs("bridge-manager", db),
    connectAs("bridge-finance", db),
    connectAs("harbor-manager", db),
  ]);
} catch (err) {
  console.error(`Demo could not start: ${(err as Error).message}`);
  process.exit(1);
}
const [caseworker, manager, finance, harbor] = clients;
try {
  heading("case worker", "Discover the server's tools over MCP");
  const tools = (await caseworker.listTools()).tools;
  expectEqual(tools.length, 10, "tool count");
  line(tools.map((t) => t.name).join(", "));

  heading("case worker", "Who am I? (identity comes from the launcher, not from tool arguments)");
  const me = expectOk(await call(caseworker, "whoami"));
  line(`${me.name} | ${me.role} | ${me.nonprofit_name}`);

  heading("case worker", "Funding before");
  const before = expectOk(await call(caseworker, "get_funding_summary", { fund_id: "fund-bridge-rent" })).funds[0];
  line(fundLine(before));
  if (before.committed_cents !== 0 || before.paid_cents !== 0) {
    throw new Error("this database already has activity from an earlier run. Run `npm run db:reset` first so the numbers match the brief's example");
  }

  heading("case worker", 'Submit a $300.00 rent request for participant par-bridge-001 (amount sent as "300.00")');
  const created = expectOk(
    await call(caseworker, "create_assistance_request", {
      participant_id: "par-bridge-001",
      fund_id: "fund-bridge-rent",
      purpose: "rent",
      description: "December rent shortfall",
      amount: "300.00",
      client_request_id: `demo-${Date.now()}`,
    }),
  );
  const requestId = created.request.id;
  expectEqual(created.request.status, "Pending", "status after create");
  line(`${requestId} is ${created.request.status} for $${created.request.amount_usd}; submitting reserves no money`);

  heading("case worker", "Try to approve it (only program managers may)");
  expectRefused(await call(caseworker, "approve_request", { request_id: requestId }), "FORBIDDEN");

  heading("program manager", "Approve it: reserves the full amount atomically");
  const approved = expectOk(await call(manager, "approve_request", { request_id: requestId, note: "Verified lease" }));
  expectEqual(approved.fund.available_usd, "9700.00", "available after approval");
  line(`status ${approved.request.status}`);
  line(fundLine(approved.fund));

  heading("program manager", "Approve it again, as a client retry would (no second reservation)");
  expectRefused(await call(manager, "approve_request", { request_id: requestId }), "INVALID_STATE");

  heading("finance", "Record the simulated payment: committed moves to paid; available is unchanged");
  const paid = expectOk(await call(finance, "record_payment", { request_id: requestId, payment_reference: "SIM-0001" }));
  expectEqual(paid.fund.paid_usd, "300.00", "paid after payment");
  expectEqual(paid.fund.committed_usd, "0.00", "committed after payment");
  expectEqual(paid.fund.available_usd, "9700.00", "available after payment");
  line(`status ${paid.request.status}`);
  line(fundLine(paid.fund));

  heading("finance", "Record the payment again (payment can succeed only once)");
  expectRefused(await call(finance, "record_payment", { request_id: requestId }), "INVALID_STATE");

  heading("case worker + program manager", "Overspend attempt: a $3,000.00 request against the $2,500.00 utility fund");
  const big = expectOk(
    await call(caseworker, "create_assistance_request", {
      participant_id: "par-bridge-002",
      fund_id: "fund-bridge-utilities",
      purpose: "utilities",
      description: "Winter utility arrears",
      amount: "3000.00",
    }),
  );
  expectRefused(await call(manager, "approve_request", { request_id: big.request.id }), "INSUFFICIENT_FUNDS");
  const rejected = expectOk(await call(manager, "reject_request", { request_id: big.request.id, reason: "Exceeds fund balance" }));
  expectEqual(rejected.fund.committed_usd, "0.00", "utility fund committed after reject");
  line(`then rejected: status ${rejected.request.status}; funding unchanged`);
  line(fundLine(rejected.fund));

  heading("program manager at Harbor Relief Network", "Look up Community Bridge's request (other nonprofit)");
  expectRefused(await call(harbor, "get_request", { request_id: requestId }), "NOT_FOUND");

  heading("finance", "Final request with its audit history");
  const final = expectOk(await call(finance, "get_request", { request_id: requestId }));
  for (const e of final.history) {
    line(`${e.at}  ${e.from_status ?? "(new)"} -> ${e.to_status}  by ${e.actor_id}${e.note ? `  "${e.note}"` : ""}`);
  }

  heading("finance", "Final funding summary");
  const summary = expectOk(await call(finance, "get_funding_summary", {}));
  for (const f of summary.funds) line(fundLine(f));
  line(`Totals: committed $${summary.totals.committed_usd} | paid $${summary.totals.paid_usd} | available $${summary.totals.available_usd}`);

  console.log(`\nDemo passed: ${checks} checks across ${step} steps.`);
} catch (err) {
  console.error(`\nDemo FAILED at step ${step}: ${(err as Error).message}`);
  process.exitCode = 1;
} finally {
  await Promise.all([caseworker.close(), manager.close(), finance.close(), harbor.close()]);
}
