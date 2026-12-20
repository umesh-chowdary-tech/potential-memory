// Logs go to stderr only. stdout is reserved for the MCP stdio protocol (R14).
type Level = "debug" | "info" | "warn" | "error";

export function log(level: Level, msg: string, fields: Record<string, unknown> = {}): void {
  if (process.env.LOG_SILENT) return;
  if (level === "debug" && !process.env.LOG_DEBUG) return;
  process.stderr.write(JSON.stringify({ ts: new Date().toISOString(), level, msg, ...fields }) + "\n");
}
