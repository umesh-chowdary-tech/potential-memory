import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { defaultDbPath, openDb } from "./db.js";
import { AppError } from "./errors.js";
import { resolveActor } from "./identity.js";
import { log } from "./logger.js";
import { createServer } from "./server.js";

// stdio entry point. The launcher (MCP client config) picks the fixture identity via env (R1).
async function main() {
  const dbPath = defaultDbPath();
  const staffId = process.env.COMMUNITY_BRIDGE_STAFF_ID;
  const db = openDb(dbPath);
  const { n } = db.prepare("SELECT COUNT(*) AS n FROM staff").get() as { n: number };
  if (n === 0) {
    log("error", "server.database_empty", { db: dbPath, hint: "Run `npm run db:reset` to create and seed the database." });
    process.exit(2);
  }
  try {
    const actor = resolveActor(db, staffId);
    log("info", "server.starting", { db: dbPath, staff_id: actor.staffId, role: actor.role, nonprofit_id: actor.nonprofitId });
  } catch (err) {
    // Refuse to start without a known identity. Run `npm run db:reset` first if the DB is empty.
    log("error", "server.identity_rejected", { reason: err instanceof AppError ? err.message : String(err), db: dbPath });
    process.exit(2);
  }
  const server = createServer(db, staffId);
  await server.connect(new StdioServerTransport());
}

main().catch((err) => {
  log("error", "server.fatal", { error: String(err) });
  process.exit(1);
});
