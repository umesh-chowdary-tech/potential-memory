import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { openDb } from "../src/db.js";
import { createHttpApp, parseAccessKeys } from "../src/http.js";
import { freshDbPath } from "./helpers/fixture.js";

const KEYS = {
  "cw-key-aaaaaaaaaaaaaaaaaaaaaaaa": "bridge-caseworker",
  "pm-key-bbbbbbbbbbbbbbbbbbbbbbbb": "bridge-manager",
  "fin-key-cccccccccccccccccccccccc": "bridge-finance",
  "harbor-key-dddddddddddddddddddd": "harbor-manager",
};

describe("HTTP mode (online testing)", () => {
  let http: Server;
  let base: string;
  const clients: Client[] = [];

  beforeAll(async () => {
    const db = openDb(freshDbPath());
    http = createHttpApp(db, parseAccessKeys(JSON.stringify(KEYS)));
    await new Promise<void>((r) => http.listen(0, "127.0.0.1", () => r()));
    base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await Promise.all(clients.map((c) => c.close()));
    await new Promise((r) => http.close(r));
  });

  async function connect(opts: { bearer?: string; pathKey?: string }) {
    const url = new URL(opts.pathKey ? `${base}/mcp/${opts.pathKey}` : `${base}/mcp`);
    const transport = new StreamableHTTPClientTransport(url, {
      requestInit: opts.bearer ? { headers: { Authorization: `Bearer ${opts.bearer}` } } : {},
    });
    const c = new Client({ name: "http-test", version: "1.0.0" });
    await c.connect(transport);
    clients.push(c);
    return c;
  }
  const data = async (c: Client, name: string, args: Record<string, unknown> = {}) => {
    const r = await c.callTool({ name, arguments: args });
    return r.isError ? { error: JSON.parse((r.content as any)[0].text).error } : (r.structuredContent as any);
  };

  it("full flow over HTTP with bearer keys and a path key", async () => {
    const cw = await connect({ bearer: "cw-key-aaaaaaaaaaaaaaaaaaaaaaaa" });
    const pm = await connect({ pathKey: "pm-key-bbbbbbbbbbbbbbbbbbbbbbbb" });
    const fin = await connect({ bearer: "fin-key-cccccccccccccccccccccccc" });
    expect((await cw.listTools()).tools).toHaveLength(10);
    expect((await data(pm, "whoami")).role).toBe("program_manager");

    const { request } = await data(cw, "create_assistance_request", {
      participant_id: "par-bridge-002", fund_id: "fund-bridge-rent", purpose: "rent", description: "Rent", amount_cents: 30000,
    });
    expect((await data(pm, "approve_request", { request_id: request.id })).fund.available_usd).toBe("9700.00");
    expect((await data(fin, "record_payment", { request_id: request.id })).fund).toMatchObject({ paid_usd: "300.00", committed_usd: "0.00" });

    const harbor = await connect({ bearer: "harbor-key-dddddddddddddddddddd" });
    expect((await data(harbor, "get_request", { request_id: request.id })).error.code).toBe("NOT_FOUND");
  });

  it("rejects missing and unknown keys with 401", async () => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
    expect((await fetch(`${base}/mcp`, { method: "POST", headers, body })).status).toBe(401);
    expect((await fetch(`${base}/mcp`, { method: "POST", headers: { ...headers, authorization: "Bearer nope" }, body })).status).toBe(401);
    expect((await fetch(`${base}/mcp/not-a-real-key-xxxxxxxxxxxxxxxx`, { method: "POST", headers, body })).status).toBe(401);
    await expect(connect({ bearer: "wrong-key-zzzzzzzzzzzzzzzzzzzz" })).rejects.toThrow();
  });

  it("health check is open, other paths 404", async () => {
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
    expect((await fetch(`${base}/other`)).status).toBe(404);
  });

  it("rejects short keys in configuration", () => {
    expect(() => parseAccessKeys(JSON.stringify({ short: "bridge-manager" }))).toThrow();
  });
});
