import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { Db } from "./db.js";
import { AppError } from "./errors.js";
import { log } from "./logger.js";
import { parseUsdToCents, USD_PATTERN } from "./money.js";
import { CommunityBridgeService } from "./service.js";

// ---- shared output schemas (R10) ----
const id = z.string().min(1).max(100);
const nullableStr = z.string().nullable();

const requestShape = z.object({
  id: z.string(),
  participant_id: z.string(),
  fund_id: z.string(),
  purpose: z.enum(["rent", "utilities", "transportation", "other"]),
  description: z.string(),
  amount_cents: z.number().int(),
  amount_usd: z.string(),
  status: z.enum(["Pending", "Approved", "Rejected", "Paid"]),
  client_request_id: nullableStr,
  created_by: z.string(),
  created_at: z.string(),
  decided_by: nullableStr,
  decided_at: nullableStr,
  decision_note: nullableStr,
  paid_by: nullableStr,
  paid_at: nullableStr,
  payment_reference: nullableStr,
});

const fundShape = z.object({
  id: z.string(),
  name: z.string(),
  allocation_cents: z.number().int(),
  committed_cents: z.number().int(),
  paid_cents: z.number().int(),
  available_cents: z.number().int(),
  pending_requests_cents: z.number().int(),
  allocation_usd: z.string(),
  committed_usd: z.string(),
  paid_usd: z.string(),
  available_usd: z.string(),
});

const transitionOutput = { request: requestShape, fund: fundShape };

/**
 * Wrap a service call as an MCP tool result. Success -> structuredContent (validated against
 * outputSchema by the SDK). Failure -> isError with a JSON body {error:{code,message,details}}.
 */
function run(toolName: string, fn: () => Record<string, unknown>): CallToolResult {
  try {
    const data = fn();
    return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data };
  } catch (err) {
    const appErr =
      err instanceof AppError ? err : new AppError("INTERNAL", "Unexpected server error.");
    if (!(err instanceof AppError)) log("error", "tool.internal_error", { tool: toolName, error: String(err) });
    else log("info", "tool.rejected", { tool: toolName, code: appErr.code });
    return {
      isError: true,
      content: [{ type: "text", text: JSON.stringify({ error: { code: appErr.code, message: appErr.message, details: appErr.details } }) }],
    };
  }
}

export function createServer(db: Db, staffId: string | undefined): McpServer {
  const svc = new CommunityBridgeService(db, staffId);
  const server = new McpServer({ name: "community-bridge", version: "1.0.0" });
  const ro = { readOnlyHint: true, openWorldHint: false };
  // Approve, reject and pay can't be undone (no cancel or refund tool), so clients that honour
  // destructiveHint ask a person to confirm before running them. Create only adds a Pending request.
  const decision = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };

  server.registerTool(
    "whoami",
    {
      title: "Current staff identity",
      description: "Return the configured caller's staff id, role and nonprofit. Identity is set by the server launcher, not by tool arguments.",
      outputSchema: { staff_id: z.string(), name: z.string(), role: z.string(), nonprofit_id: z.string(), nonprofit_name: z.string() },
      annotations: ro,
    },
    async () => run("whoami", () => svc.whoami()),
  );

  server.registerTool(
    "list_participants",
    {
      title: "Find participants",
      description: "List participants in the caller's nonprofit, optionally filtered by a name substring.",
      inputSchema: { name_contains: z.string().min(1).max(100).optional() },
      outputSchema: { participants: z.array(z.object({ id: z.string(), name: z.string() })) },
      annotations: ro,
    },
    async (args) => run("list_participants", () => svc.listParticipants(args)),
  );

  server.registerTool(
    "list_funds",
    {
      title: "List funds",
      description: "List the caller's nonprofit funds with allocation, committed, paid and available amounts (integer cents plus USD strings).",
      outputSchema: { funds: z.array(fundShape) },
      annotations: ro,
    },
    async () => run("list_funds", () => svc.listFunds()),
  );

  server.registerTool(
    "get_funding_summary",
    {
      title: "Funding summary",
      description:
        "Funding summary for one fund or all funds in the caller's nonprofit. available = allocation - committed - paid. pending_requests_cents is informational; pending requests do not reserve money.",
      inputSchema: { fund_id: id.optional() },
      outputSchema: {
        nonprofit_id: z.string(),
        funds: z.array(fundShape),
        totals: z.object({
          allocation_cents: z.number().int(),
          committed_cents: z.number().int(),
          paid_cents: z.number().int(),
          available_cents: z.number().int(),
          allocation_usd: z.string(),
          committed_usd: z.string(),
          paid_usd: z.string(),
          available_usd: z.string(),
        }),
      },
      annotations: ro,
    },
    async (args) => run("get_funding_summary", () => svc.getFundingSummary(args)),
  );

  server.registerTool(
    "create_assistance_request",
    {
      title: "Submit assistance request",
      description:
        "Case workers only. Submit a request for an existing participant against a fund. Starts as Pending and does NOT reserve money. " +
        'amount is US dollars as a string, exact to the cent, e.g. "300" or "300.00". Pass client_request_id to make retries safe: ' +
        "repeating the same call returns the original request instead of creating a duplicate.",
      inputSchema: {
        participant_id: id,
        fund_id: id,
        purpose: z.enum(["rent", "utilities", "transportation", "other"]),
        description: z.string().trim().min(1).max(500),
        amount: z
          .string()
          .regex(USD_PATTERN, 'US dollars like "300.00": digits, at most 2 decimals, no sign, commas or symbols')
          .describe('Amount in US dollars, e.g. "300.00". Must be between 0.01 and 1000000.00.'),
        client_request_id: z.string().min(1).max(100).optional(),
      },
      outputSchema: { request: requestShape, replayed: z.boolean() },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ amount, ...rest }) =>
      run("create_assistance_request", () => svc.createRequest({ ...rest, amount_cents: parseUsdToCents(amount) })),
  );

  server.registerTool(
    "approve_request",
    {
      title: "Approve request",
      description:
        "Program managers only. Move a Pending request to Approved and reserve its full amount against the fund, atomically. " +
        "Fails with INSUFFICIENT_FUNDS if available money is too low, or INVALID_STATE if the request is not Pending (e.g. a retry after success).",
      inputSchema: { request_id: id, note: z.string().max(500).optional() },
      outputSchema: transitionOutput,
      annotations: decision,
    },
    async (args) => run("approve_request", () => svc.approveRequest(args)),
  );

  server.registerTool(
    "reject_request",
    {
      title: "Reject request",
      description: "Program managers only. Move a Pending request to Rejected. Funding is not changed.",
      inputSchema: { request_id: id, reason: z.string().max(500).optional() },
      outputSchema: transitionOutput,
      annotations: decision,
    },
    async (args) => run("reject_request", () => svc.rejectRequest(args)),
  );

  server.registerTool(
    "record_payment",
    {
      title: "Record simulated payment",
      description:
        "Finance staff only. Record a simulated payment for the full amount of an Approved request, moving it to Paid. " +
        "Moves money from committed to paid; available is unchanged. Succeeds once per request; retries return INVALID_STATE.",
      inputSchema: { request_id: id, payment_reference: z.string().max(100).optional() },
      outputSchema: transitionOutput,
      annotations: decision,
    },
    async (args) => run("record_payment", () => svc.recordPayment(args)),
  );

  server.registerTool(
    "get_request",
    {
      title: "Get request",
      description: "Get one assistance request in the caller's nonprofit, with its status history.",
      inputSchema: { request_id: id },
      outputSchema: {
        request: requestShape,
        history: z.array(
          z.object({ from_status: nullableStr, to_status: z.string(), actor_id: z.string(), at: z.string(), note: nullableStr }),
        ),
      },
      annotations: ro,
    },
    async (args) => run("get_request", () => svc.getRequest(args)),
  );

  server.registerTool(
    "list_requests",
    {
      title: "List requests",
      description: "List assistance requests in the caller's nonprofit, newest first, with optional filters.",
      inputSchema: {
        status: z.enum(["Pending", "Approved", "Rejected", "Paid"]).optional(),
        fund_id: id.optional(),
        participant_id: id.optional(),
        limit: z.number().int().min(1).max(200).optional(),
      },
      outputSchema: { requests: z.array(requestShape) },
      annotations: ro,
    },
    async (args) => run("list_requests", () => svc.listRequests(args)),
  );

  return server;
}
