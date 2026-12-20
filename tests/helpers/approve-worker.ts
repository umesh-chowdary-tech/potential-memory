// Runs in a separate OS process to race approvals against the same database file.
import { openDb } from "../../src/db.js";
import { CommunityBridgeService } from "../../src/service.js";

const [dbPath, requestId] = process.argv.slice(2) as [string, string];
const svc = new CommunityBridgeService(openDb(dbPath), "bridge-manager");
try {
  svc.approveRequest({ request_id: requestId });
  process.stdout.write(JSON.stringify({ requestId, ok: true }));
} catch (e: any) {
  process.stdout.write(JSON.stringify({ requestId, ok: false, code: e.code ?? String(e) }));
}
