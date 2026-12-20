// Reproducible MCP demo (no language model): discover tools, create -> approve -> pay, final summary.
// Usage: npm run db:reset && npm run demo
import { defaultDbPath } from "../src/db.js";
import { call, connectAs } from "./mcp-client.js";

const db = defaultDbPath();
const show = (label: string, v: unknown) => console.log(`\n== ${label}\n${JSON.stringify(v, null, 2)}`);

const caseworker = await connectAs("bridge-caseworker", db);
const manager = await connectAs("bridge-manager", db);
const finance = await connectAs("bridge-finance", db);
try {
  const tools = await caseworker.listTools();
  show("Discovered tools", tools.tools.map((t) => t.name));

  show("whoami (case worker)", (await call(caseworker, "whoami")).data);
  show("Funding before", (await call(caseworker, "get_funding_summary", { fund_id: "fund-bridge-rent" })).data.funds[0]);

  const created = await call(caseworker, "create_assistance_request", {
    participant_id: "par-bridge-001",
    fund_id: "fund-bridge-rent",
    purpose: "rent",
    description: "December rent shortfall",
    amount_cents: 30000,
    client_request_id: `demo-${Date.now()}`,
  });
  if (!created.ok) throw new Error(JSON.stringify(created.error));
  const requestId = created.data.request.id;
  show("Created (case worker)", created.data.request);

  const approved = await call(manager, "approve_request", { request_id: requestId, note: "Verified lease" });
  if (!approved.ok) throw new Error(JSON.stringify(approved.error));
  show("Approved (program manager) - fund after approval", approved.data.fund);

  const paid = await call(finance, "record_payment", { request_id: requestId, payment_reference: "SIM-0001" });
  if (!paid.ok) throw new Error(JSON.stringify(paid.error));
  show("Paid (finance) - fund after payment", paid.data.fund);

  show("Payment retry is rejected without effect", await call(finance, "record_payment", { request_id: requestId }));
  show("Final request", (await call(finance, "get_request", { request_id: requestId })).data);
  show("Final funding summary", (await call(finance, "get_funding_summary", {})).data);
} finally {
  await Promise.all([caseworker.close(), manager.close(), finance.close()]);
}
