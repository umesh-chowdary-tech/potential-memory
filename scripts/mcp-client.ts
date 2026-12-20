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
  // Keep the server's stderr while it starts, so a startup refusal (empty DB, unknown identity) is
  // reported instead of a bare "Connection closed". The listener stays on afterwards so the pipe
  // keeps draining, but later log lines are dropped instead of piling up in memory.
  let starting = true;
  let stderr = "";
  transport.stderr?.on("data", (chunk: Buffer) => {
    if (starting) stderr += chunk.toString();
  });
  const client = new Client({ name: "community-bridge-demo", version: "1.0.0" });
  try {
    await client.connect(transport);
  } catch (err) {
    const reasons = stderr
      .split(/\r?\n/)
      .filter((l) => l.trim())
      .map((l) => {
        try {
          const e = JSON.parse(l);
          return [e.msg, e.reason, e.hint].filter(Boolean).join(": ");
        } catch {
          return l;
        }
      });
    throw new Error(
      `MCP server for ${staffId ?? "(no identity)"} exited during startup` +
        (reasons.length ? `:\n  ${reasons.join("\n  ")}` : ` (${(err as Error).message})`),
    );
  }
  starting = false;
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
