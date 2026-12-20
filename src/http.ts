import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { pathToFileURL } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { defaultDbPath, openDb, type Db } from "./db.js";
import { resolveActor } from "./identity.js";
import { log } from "./logger.js";
import { createServer } from "./server.js";

/**
 * HTTP entry point for online testing (Streamable HTTP, stateless).
 *
 * This is a stand-in for OAuth (SPEC section 7), not a replacement: each fixture identity gets a
 * secret access key, configured server-side in MCP_ACCESS_KEYS as JSON {"<key>": "<staff id>"}.
 * The caller presents the key as `Authorization: Bearer <key>` or, for clients that cannot set
 * headers, in the URL path `/mcp/<key>`. The key maps to a staff id; tool arguments never do (R1).
 */
export function parseAccessKeys(raw: string | undefined): Map<string, string> {
  if (!raw) throw new Error("MCP_ACCESS_KEYS is not set");
  const obj = JSON.parse(raw) as Record<string, string>;
  const keys = new Map<string, string>();
  for (const [key, staffId] of Object.entries(obj)) {
    if (key.length < 24) throw new Error("Each access key must be at least 24 characters");
    keys.set(key, staffId);
  }
  if (keys.size === 0) throw new Error("MCP_ACCESS_KEYS is empty");
  return keys;
}

function lookupKey(keys: Map<string, string>, presented: string | undefined): string | undefined {
  if (!presented) return undefined;
  const p = Buffer.from(presented);
  for (const [key, staffId] of keys) {
    const k = Buffer.from(key);
    if (k.length === p.length && timingSafeEqual(k, p)) return staffId;
  }
  return undefined;
}

function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}) {
  res.writeHead(status, { "content-type": "application/json", ...extraHeaders }).end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage, limit = 1_000_000): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new Error("body too large");
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : undefined;
}

export function createHttpApp(db: Db, keys: Map<string, string>) {
  return createHttpServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/healthz") return sendJson(res, 200, { ok: true });

    const m = url.pathname.match(/^\/mcp(?:\/([^/]+))?\/?$/);
    if (!m) return sendJson(res, 404, { error: "not found" });

    const auth = req.headers.authorization;
    const bearer = auth?.startsWith("Bearer ") ? auth.slice(7).trim() : undefined;
    const staffId = lookupKey(keys, bearer ?? m[1]);
    if (!staffId) {
      log("warn", "http.unauthenticated", { path: m[1] ? "/mcp/<redacted>" : "/mcp" });
      return sendJson(res, 401, { jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized: missing or unknown access key" }, id: null },
        { "www-authenticate": 'Bearer realm="community-bridge"' });
    }
    try {
      resolveActor(db, staffId); // key must still map to a real staff member
    } catch {
      return sendJson(res, 401, { jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized" }, id: null });
    }

    if (req.method !== "POST") {
      // Stateless server: no standalone SSE stream or session to delete.
      return sendJson(res, 405, { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null }, { allow: "POST" });
    }

    let body: unknown;
    try {
      body = await readBody(req);
    } catch {
      return sendJson(res, 400, { jsonrpc: "2.0", error: { code: -32700, message: "Parse error" }, id: null });
    }

    // Stateless mode: a fresh MCP server per request, bound to this caller's identity.
    const server = createServer(db, staffId);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (err) {
      log("error", "http.request_failed", { error: String(err) });
      if (!res.headersSent) sendJson(res, 500, { jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null });
    }
  });
}

async function main() {
  const keys = parseAccessKeys(process.env.MCP_ACCESS_KEYS);
  const db = openDb(defaultDbPath());
  for (const staffId of keys.values()) resolveActor(db, staffId); // fail fast on bad config
  const port = Number(process.env.PORT ?? 3000);
  createHttpApp(db, keys).listen(port, "0.0.0.0", () => log("info", "http.listening", { port, identities: [...keys.values()] }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    log("error", "http.fatal", { error: String(err) });
    process.exit(1);
  });
}
