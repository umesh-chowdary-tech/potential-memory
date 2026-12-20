import { rmSync } from "node:fs";
import { openDb, type Db } from "./db.js";

// Synthetic fixture data: two nonprofits, each with participants, funds and one
// staff identity per role. Staff ids are the "trusted fixture identities" selected
// by the launcher via COMMUNITY_BRIDGE_STAFF_ID (R1, R13).
export const SEED = {
  nonprofits: [
    { id: "np-bridge", name: "Community Bridge" },
    { id: "np-harbor", name: "Harbor Relief Network" },
  ],
  staff: [
    { id: "bridge-caseworker", nonprofit_id: "np-bridge", name: "Casey Worker", role: "case_worker" },
    { id: "bridge-manager", nonprofit_id: "np-bridge", name: "Morgan Manager", role: "program_manager" },
    { id: "bridge-finance", nonprofit_id: "np-bridge", name: "Finley Finance", role: "finance" },
    { id: "harbor-caseworker", nonprofit_id: "np-harbor", name: "Harper Case", role: "case_worker" },
    { id: "harbor-manager", nonprofit_id: "np-harbor", name: "Hayden Lead", role: "program_manager" },
    { id: "harbor-finance", nonprofit_id: "np-harbor", name: "Hollis Ledger", role: "finance" },
  ],
  participants: [
    { id: "par-bridge-001", nonprofit_id: "np-bridge", name: "Avery Johnson" },
    { id: "par-bridge-002", nonprofit_id: "np-bridge", name: "Jordan Lee" },
    { id: "par-bridge-003", nonprofit_id: "np-bridge", name: "Riley Smith" },
    { id: "par-harbor-001", nonprofit_id: "np-harbor", name: "Quinn Taylor" },
    { id: "par-harbor-002", nonprofit_id: "np-harbor", name: "Rowan Garcia" },
  ],
  funds: [
    { id: "fund-bridge-rent", nonprofit_id: "np-bridge", name: "Emergency Rent Fund 2026", allocation_cents: 1_000_000 },
    { id: "fund-bridge-utilities", nonprofit_id: "np-bridge", name: "Utility Relief Fund 2026", allocation_cents: 250_000 },
    { id: "fund-harbor-transport", nonprofit_id: "np-harbor", name: "Transportation Assistance Fund", allocation_cents: 500_000 },
  ],
} as const;

export function seed(db: Db): void {
  db.exec("BEGIN");
  try {
    for (const n of SEED.nonprofits) db.prepare("INSERT INTO nonprofits (id, name) VALUES (?, ?)").run(n.id, n.name);
    for (const s of SEED.staff)
      db.prepare("INSERT INTO staff (id, nonprofit_id, name, role) VALUES (?, ?, ?, ?)").run(s.id, s.nonprofit_id, s.name, s.role);
    for (const p of SEED.participants)
      db.prepare("INSERT INTO participants (id, nonprofit_id, name) VALUES (?, ?, ?)").run(p.id, p.nonprofit_id, p.name);
    for (const f of SEED.funds)
      db.prepare("INSERT INTO funds (id, nonprofit_id, name, allocation_cents) VALUES (?, ?, ?, ?)").run(
        f.id, f.nonprofit_id, f.name, f.allocation_cents,
      );
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

/** Delete the database file (and WAL sidecars), recreate the schema and load fixtures. */
export function resetDatabase(path: string): void {
  for (const suffix of ["", "-wal", "-shm"]) rmSync(path + suffix, { force: true });
  const db = openDb(path);
  try {
    seed(db);
  } finally {
    db.close();
  }
}
