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
      description: "Rent", amount: "300",
    });
    expect(created.ok).toBe(true);
    // "300" means $300.00, never $3.00 (dollars at the MCP boundary, exact cents inside)
    expect(created.ok && created.data.request).toMatchObject({ amount_cents: 30000, amount_usd: "300.00" });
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
    const args = { participant_id: "par-bridge-001", fund_id: "fund-bridge-rent", purpose: "rent", description: "x" };
    const count = async () => ((await cw.callTool({ name: "list_requests", arguments: {} })).structuredContent as any).requests.length;
    const before = await count(); // this describe block shares one database with the flow test above
    for (const amount of ["12.345", "-5", "1,000.00", "$300", "1e3", 300]) {
      const res = await cw.callTool({ name: "create_assistance_request", arguments: { ...args, amount } });
      expect(res.isError, `amount ${JSON.stringify(amount)} should be rejected`).toBe(true);
    }
    for (const amount of ["0", "0.00", "1000000.01"]) {
      const res = await cw.callTool({ name: "create_assistance_request", arguments: { ...args, amount } });
      expect(JSON.parse((res.content as any)[0].text).error.code).toBe("VALIDATION_ERROR");
    }
    expect(await count()).toBe(before); // nothing was created
  });

  it("tools/list advertises the dollar format so models can see it", async () => {
    const cw = await connect("bridge-caseworker");
    const tool = (await cw.listTools()).tools.find((t) => t.name === "create_assistance_request")!;
    expect((tool.inputSchema.properties as any).amount).toMatchObject({ type: "string", pattern: expect.any(String) });
  });

  it("approve, reject and pay are marked destructive so clients ask a person first", async () => {
    const cw = await connect("bridge-caseworker");
    const hints = Object.fromEntries((await cw.listTools()).tools.map((t) => [t.name, t.annotations?.destructiveHint]));
    expect(hints).toMatchObject({ approve_request: true, reject_request: true, record_payment: true, create_assistance_request: false });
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
