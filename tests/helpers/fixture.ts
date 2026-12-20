import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../../src/db.js";
import { resetDatabase } from "../../src/seed.js";
import { CommunityBridgeService } from "../../src/service.js";

export function freshDbPath(): string {
  const path = join(mkdtempSync(join(tmpdir(), "cb-test-")), "test.db");
  resetDatabase(path);
  return path;
}

export function setup() {
  const path = freshDbPath();
  const db: Db = openDb(path);
  const as = (staffId: string | undefined) => new CommunityBridgeService(db, staffId);
  return {
    path,
    db,
    as,
    cw: as("bridge-caseworker"),
    pm: as("bridge-manager"),
    fin: as("bridge-finance"),
    harborCw: as("harbor-caseworker"),
    harborPm: as("harbor-manager"),
    harborFin: as("harbor-finance"),
  };
}

export const baseRequest = {
  participant_id: "par-bridge-001",
  fund_id: "fund-bridge-rent",
  purpose: "rent" as const,
  description: "Rent shortfall",
  amount_cents: 30000,
};

/** Snapshot of all business state, to assert that failed actions change nothing. */
export function snapshot(db: Db) {
  return {
    funds: db.prepare("SELECT * FROM funds ORDER BY id").all(),
    requests: db.prepare("SELECT * FROM assistance_requests ORDER BY id").all(),
    events: db.prepare("SELECT COUNT(*) AS n FROM request_events").get(),
  };
}
