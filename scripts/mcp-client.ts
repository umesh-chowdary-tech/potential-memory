import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

export const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Launch the stdio server as a given fixture identity and connect an MCP client to it. */
export async function connectAs(staffId: string | undefined, dbPath: string): Promise<Client> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    COMMUNITY_BRIDGE_DB: dbPath,
  };
  if (staffId !== undefined) env.COMMUNITY_BRIDGE_STAFF_ID = staffId;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--disable-warning=ExperimentalWarning", "--import", "tsx", resolve(PROJECT_ROOT, "src/index.ts")],
    cwd: PROJECT_ROOT,
    env,
    stderr: "pipe",
  });
  const client = new Client({ name: "community-bridge-demo", version: "1.0.0" });
  await client.connect(transport);
  return client;
}

/** Call a tool; return structuredContent on success, or the parsed error body. */
export async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const res = await client.callTool({ name, arguments: args });
  if (res.isError) {
    const text = (res.content as { type: string; text: string }[])[0]?.text ?? "{}";
    return { ok: false as const, error: JSON.parse(text).error as { code: string; message: string; details: unknown } };
  }
  return { ok: true as const, data: res.structuredContent as any };
}
