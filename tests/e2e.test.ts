import { afterAll, describe, expect, it } from "vitest";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { call, connectAs } from "../scripts/mcp-client.js";
import { freshDbPath } from "./helpers/fixture.js";

describe("end-to-end through MCP stdio (R1-R7, R10, R14)", () => {
  const dbPath = freshDbPath();
  const clients: Client[] = [];
  const connect = async (id: string) => {
    const c = await connectAs(id, dbPath);
    clients.push(c);
    return c;
  };
  afterAll(async () => {
    await Promise.all(clients.map((c) => c.close()));
  });

  it("discovers tools, then create -> approve -> pay -> summary with the right identities", async () => {
    const cw = await connect("bridge-caseworker");
    const pm = await connect("bridge-manager");
    const fin = await connect("bridge-finance");

    const { tools } = await cw.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      ["approve_request", "create_assistance_request", "get_funding_summary", "get_request", "list_funds",
        "list_participants", "list_requests", "record_payment", "reject_request", "whoami"].sort(),
    );
    expect(tools.every((t) => t.outputSchema)).toBe(true);

    const created = await call(cw, "create_assistance_request", {
      participant_id: "par-bridge-001", fund_id: "fund-bridge-rent", purpose: "rent",
      description: "Rent", amount_cents: 30000,
    });
    expect(created.ok).toBe(true);
    const id = created.ok && created.data.request.id;

    // Wrong role through MCP is refused
    const forbidden = await call(cw, "approve_request", { request_id: id });
    expect(forbidden).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });

    const approved = await call(pm, "approve_request", { request_id: id });
    expect(approved.ok && approved.data.fund.available_cents).toBe(970000);

    const paid = await call(fin, "record_payment", { request_id: id });
    expect(paid.ok && paid.data.fund).toMatchObject({ committed_cents: 0, paid_cents: 30000, available_cents: 970000 });

    const retry = await call(fin, "record_payment", { request_id: id });
    expect(retry).toMatchObject({ ok: false, error: { code: "INVALID_STATE" } });

    const summary = await call(fin, "get_funding_summary", { fund_id: "fund-bridge-rent" });
    expect(summary.ok && summary.data.funds[0]).toMatchObject({ paid_usd: "300.00", committed_usd: "0.00", available_usd: "9700.00" });

    // Other nonprofit cannot see it
    const harbor = await connect("harbor-manager");
    expect(await call(harbor, "get_request", { request_id: id })).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
  });

  it("schema validation rejects bad input before any business logic", async () => {
    const cw = await connect("bridge-caseworker");
    const res = await cw.callTool({
      name: "create_assistance_request",
      arguments: { participant_id: "par-bridge-001", fund_id: "fund-bridge-rent", purpose: "rent", description: "x", amount_cents: 12.5 },
    });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toMatch(/amount_cents/);
  });

  it("tool arguments cannot change identity (extra fields are ignored)", async () => {
    const cw = await connect("bridge-caseworker");
    const res = await cw.callTool({ name: "whoami", arguments: { staff_id: "bridge-manager", role: "program_manager" } });
    expect((res.structuredContent as any).role).toBe("case_worker");
  });

  it("server refuses to start with a missing or unknown identity", async () => {
    await expect(connectAs(undefined, dbPath)).rejects.toThrow();
    await expect(connectAs("intruder", dbPath)).rejects.toThrow();
  });
});
