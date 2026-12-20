// Runs in its own OS process so that races go through real, separate SQLite connections.
// Protocol: print "ready" once set up, wait for "go" on stdin, perform one action, print one JSON result.
// The parent sends "go" to every worker at once, so they all hit the database within a few
// milliseconds of each other (measured 2 to 8 ms). Without this barrier, process start-up jitter (hundreds of ms)
// meant workers often ran one after another and a check-then-act bug could slip through.
import { createInterface } from "node:readline";
import { openDb } from "../../src/db.js";
import { CommunityBridgeService } from "../../src/service.js";

const [dbPath, action, arg] = process.argv.slice(2) as [string, string, string];
const db = openDb(dbPath);
const as = (staffId: string) => new CommunityBridgeService(db, staffId);

function act(): { request?: { id: string }; replayed?: boolean } {
  switch (action) {
    case "approve":
      return as("bridge-manager").approveRequest({ request_id: arg });
    case "reject":
      return as("bridge-manager").rejectRequest({ request_id: arg });
    case "pay":
      return as("bridge-finance").recordPayment({ request_id: arg });
    case "create":
      return as("bridge-caseworker").createRequest({
        participant_id: "par-bridge-001",
        fund_id: "fund-bridge-rent",
        purpose: "rent",
        description: "Race",
        amount_cents: 30000,
        client_request_id: arg,
      });
    default:
      throw new Error(`unknown action ${action}`);
  }
}

const rl = createInterface({ input: process.stdin });
rl.once("line", () => {
  const firedAt = performance.timeOrigin + performance.now();
  let result: Record<string, unknown>;
  try {
    const r = act();
    result = { action, ok: true, firedAt, id: r.request?.id, replayed: r.replayed };
  } catch (e: any) {
    result = { action, ok: false, firedAt, code: e.code ?? String(e) };
  }
  process.stdout.write(JSON.stringify(result) + "\n");
  rl.close();
  db.close();
});
process.stdout.write("ready\n");
