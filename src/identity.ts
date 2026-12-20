import type { Db } from "./db.js";
import { AppError } from "./errors.js";

export type Role = "case_worker" | "program_manager" | "finance";
export interface Actor {
  staffId: string;
  nonprofitId: string;
  role: Role;
  name: string;
}

/**
 * Resolve the launcher-supplied staff id to role + nonprofit from the database (R1).
 * Identity never comes from tool arguments, so nothing a caller types can change it.
 */
export function resolveActor(db: Db, staffId: string | undefined): Actor {
  if (!staffId || !staffId.trim()) {
    throw new AppError("UNAUTHENTICATED", "No caller identity configured (set COMMUNITY_BRIDGE_STAFF_ID).");
  }
  const row = db
    .prepare("SELECT id, nonprofit_id, role, name FROM staff WHERE id = ?")
    .get(staffId.trim()) as { id: string; nonprofit_id: string; role: Role; name: string } | undefined;
  if (!row) throw new AppError("UNAUTHENTICATED", "Unknown caller identity.");
  return { staffId: row.id, nonprofitId: row.nonprofit_id, role: row.role, name: row.name };
}

// Permission matrix (R3). All roles read; one role per write action.
export type Action = "read" | "create_request" | "decide_request" | "record_payment";
const PERMISSIONS: Record<Action, readonly Role[]> = {
  read: ["case_worker", "program_manager", "finance"],
  create_request: ["case_worker"],
  decide_request: ["program_manager"],
  record_payment: ["finance"],
};

export function authorize(actor: Actor, action: Action): void {
  if (!PERMISSIONS[action].includes(actor.role)) {
    throw new AppError("FORBIDDEN", `Role '${actor.role}' may not perform '${action}'.`, { role: actor.role, action });
  }
}
