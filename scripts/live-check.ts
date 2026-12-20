// Validate a running HTTP-mode server end to end (HTTP mode is a test-only extra).
// Usage (bash):       MCP_URL=https://host MCP_ACCESS_KEYS='{"<key>":"<staff id>",...}' npm run live-check
// Usage (PowerShell): $env:MCP_URL="https://host"; $env:MCP_ACCESS_KEYS='{...}'; npm run live-check
// Note: it creates a few requests on the target server.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const BASE = (process.env.MCP_URL ?? "http://localhost:3000").replace(/\/$/, "") + "/mcp";
const keys: Record<string, string> = JSON.parse(process.env.MCP_ACCESS_KEYS ?? "{}");
const keyFor = (staff: string) => {
  const k = Object.keys(keys).find((key) => keys[key] === staff);
  if (!k) throw new Error(`MCP_ACCESS_KEYS has no key for ${staff}`);
  return k;
};

let pass = 0;
let fail = 0;
const check = (name: string, ok: boolean, info = "") => {
  ok ? pass++ : fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${info ? `  (${info})` : ""}`);
};

const clients = new Map<string, Client>();
async function connect(staff: string, viaHeader = false): Promise<Client> {
  const key = keyFor(staff);
  const url = new URL(viaHeader ? BASE : `${BASE}/${key}`);
  const opts = viaHeader ? { requestInit: { headers: { Authorization: `Bearer ${key}` } } } : {};
  const c = new Client({ name: "live-check", version: "1.0.0" });
  await c.connect(new StreamableHTTPClientTransport(url, opts));
  return c;
}
function as(staff: string): Client {
  const c = clients.get(staff);
  if (!c) throw new Error(`not connected as ${staff}`);
  return c;
}
async function call(c: Client, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const r = await c.callTool({ name, arguments: args });
  if (!r.isError) return r.structuredContent;
  const text = (r.content as { text: string }[])[0]?.text ?? "";
  try {
    return { err: JSON.parse(text).error.code }; // business error from our server
  } catch {
    return { err: "SCHEMA", message: text }; // input rejected by the SDK's schema validation
  }
}

const staffIds = [...new Set(Object.values(keys))];
for (const staff of staffIds) {
  const c = await connect(staff);
  clients.set(staff, c);
  const w = await call(c, "whoami");
  const tools = (await c.listTools()).tools.length;
  check(`URL for ${staff}: connects, 10 tools, whoami correct`, w.staff_id === staff && tools === 10, `${w.role} @ ${w.nonprofit_id}`);
}
const header = await connect("bridge-finance", true);
check("Bearer header login works", (await call(header, "whoami")).staff_id === "bridge-finance");

const req = { participant_id: "par-bridge-001", fund_id: "fund-bridge-rent", purpose: "rent", description: "Live check" };
const fundNow = async () => (await call(as("bridge-caseworker"), "get_funding_summary", { fund_id: "fund-bridge-rent" })).funds[0];
const before = await fundNow();
const created = await call(as("bridge-caseworker"), "create_assistance_request", { ...req, amount: "300.00" });
const id = created.request?.id;
check("Case worker creates $300 request -> Pending, no money reserved",
  created.request?.status === "Pending" && created.request?.amount_usd === "300.00" && (await fundNow()).committed_cents === before.committed_cents);
check("Manager cannot create", (await call(as("bridge-manager"), "create_assistance_request", { ...req, amount: "1.00" })).err === "FORBIDDEN");
check("Case worker cannot approve", (await call(as("bridge-caseworker"), "approve_request", { request_id: id })).err === "FORBIDDEN");
check("Finance cannot pay a Pending request", (await call(as("bridge-finance"), "record_payment", { request_id: id })).err === "INVALID_STATE");
check("Other nonprofit's manager cannot see or approve it", (await call(as("harbor-manager"), "approve_request", { request_id: id })).err === "NOT_FOUND");
const approved = await call(as("bridge-manager"), "approve_request", { request_id: id });
check("Manager approves -> committed +$300, available -$300",
  approved.request?.status === "Approved" && approved.fund.committed_cents === before.committed_cents + 30000 &&
  approved.fund.available_cents === before.available_cents - 30000, `available ${approved.fund?.available_usd}`);
check("Second approval refused (no double reserve)", (await call(as("bridge-manager"), "approve_request", { request_id: id })).err === "INVALID_STATE");
check("Case worker cannot pay", (await call(as("bridge-caseworker"), "record_payment", { request_id: id })).err === "FORBIDDEN");
const paid = await call(as("bridge-finance"), "record_payment", { request_id: id, payment_reference: "LIVE-1" });
check("Finance pays -> committed back, paid +$300, available unchanged",
  paid.request?.status === "Paid" && paid.fund.committed_cents === before.committed_cents &&
  paid.fund.paid_cents === before.paid_cents + 30000 && paid.fund.available_cents === before.available_cents - 30000,
  `paid ${paid.fund?.paid_usd}, available ${paid.fund?.available_usd}`);
check("Second payment refused", (await call(as("bridge-finance"), "record_payment", { request_id: id })).err === "INVALID_STATE");
const big = await call(as("bridge-caseworker"), "create_assistance_request",
  { ...req, fund_id: "fund-bridge-utilities", purpose: "utilities", description: "Too big", amount: "3000.00" });
check("Approval over available -> INSUFFICIENT_FUNDS", (await call(as("bridge-manager"), "approve_request", { request_id: big.request.id })).err === "INSUFFICIENT_FUNDS");
const rejected = await call(as("bridge-manager"), "reject_request", { request_id: big.request.id, reason: "Over budget" });
check("Reject leaves funding unchanged", rejected.request?.status === "Rejected" && rejected.fund.committed_cents === 0);
check("Harbor case worker cannot use a Bridge fund",
  (await call(as("harbor-caseworker"), "create_assistance_request", { ...req, participant_id: "par-harbor-001", amount: "1.00" })).err === "NOT_FOUND");
check("Harbor sees only its own fund", JSON.stringify((await call(as("harbor-finance"), "list_funds")).funds.map((f: { id: string }) => f.id)) === '["fund-harbor-transport"]');
check("Negative amount rejected by input validation", (await call(as("bridge-caseworker"), "create_assistance_request", { ...req, amount: "-5" })).err !== undefined);
const history = await call(as("bridge-finance"), "get_request", { request_id: id });
check("History shows Pending -> Approved -> Paid", history.history.map((e: { to_status: string }) => e.to_status).join(">") === "Pending>Approved>Paid");
const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
const H = { "content-type": "application/json", accept: "application/json, text/event-stream" };
check("No key -> 401", (await fetch(BASE, { method: "POST", headers: H, body })).status === 401);
check("Wrong key -> 401", (await fetch(`${BASE}/not-a-real-key-000000000000000000`, { method: "POST", headers: H, body })).status === 401);

console.log(`\n${pass} passed, ${fail} failed`);
for (const c of [...clients.values(), header]) await c.close();
process.exit(fail === 0 ? 0 : 1);
