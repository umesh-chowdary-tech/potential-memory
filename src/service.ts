import { randomUUID } from "node:crypto";
import { inWriteTransaction, type Db } from "./db.js";
import { AppError } from "./errors.js";
import { authorize, resolveActor, type Actor } from "./identity.js";
import { formatUsd, MAX_AMOUNT_CENTS } from "./money.js";
import { log } from "./logger.js";

export type RequestStatus = "Pending" | "Approved" | "Rejected" | "Paid";
export type Purpose = "rent" | "utilities" | "transportation" | "other";

interface RequestRow {
  id: string;
  nonprofit_id: string;
  participant_id: string;
  fund_id: string;
  purpose: Purpose;
  description: string;
  amount_cents: number;
  status: RequestStatus;
  client_request_id: string | null;
  created_by: string;
  created_at: string;
  decided_by: string | null;
  decided_at: string | null;
  decision_note: string | null;
  paid_by: string | null;
  paid_at: string | null;
  payment_reference: string | null;
}

interface FundRow {
  id: string;
  nonprofit_id: string;
  name: string;
  allocation_cents: number;
  committed_cents: number;
  paid_cents: number;
}

export function toRequestDto(r: RequestRow) {
  return {
    id: r.id,
    participant_id: r.participant_id,
    fund_id: r.fund_id,
    purpose: r.purpose,
    description: r.description,
    amount_cents: r.amount_cents,
    amount_usd: formatUsd(r.amount_cents),
    status: r.status,
    client_request_id: r.client_request_id,
    created_by: r.created_by,
    created_at: r.created_at,
    decided_by: r.decided_by,
    decided_at: r.decided_at,
    decision_note: r.decision_note,
    paid_by: r.paid_by,
    paid_at: r.paid_at,
    payment_reference: r.payment_reference,
  };
}
export type RequestDto = ReturnType<typeof toRequestDto>;

export function toFundDto(f: FundRow, pendingCents = 0) {
  const available = f.allocation_cents - f.committed_cents - f.paid_cents;
  return {
    id: f.id,
    name: f.name,
    allocation_cents: f.allocation_cents,
    committed_cents: f.committed_cents,
    paid_cents: f.paid_cents,
    available_cents: available,
    pending_requests_cents: pendingCents,
    allocation_usd: formatUsd(f.allocation_cents),
    committed_usd: formatUsd(f.committed_cents),
    paid_usd: formatUsd(f.paid_cents),
    available_usd: formatUsd(available),
  };
}
export type FundDto = ReturnType<typeof toFundDto>;

const now = () => new Date().toISOString();

/**
 * Business operations. Every call takes the launcher identity (staffId) and resolves it
 * fresh, then checks role (R3) and scopes every query by the caller's nonprofit (R2).
 * Records from another nonprofit are reported as NOT_FOUND so their existence does not leak.
 */
export class CommunityBridgeService {
  constructor(private readonly db: Db, private readonly staffId: string | undefined) {}

  private actor(): Actor {
    return resolveActor(this.db, this.staffId);
  }

  whoami() {
    const a = this.actor();
    const np = this.db.prepare("SELECT name FROM nonprofits WHERE id = ?").get(a.nonprofitId) as { name: string };
    return { staff_id: a.staffId, name: a.name, role: a.role, nonprofit_id: a.nonprofitId, nonprofit_name: np.name };
  }

  listParticipants(input: { name_contains?: string | undefined }) {
    const a = this.actor();
    authorize(a, "read");
    const rows = this.db
      .prepare(
        "SELECT id, name FROM participants WHERE nonprofit_id = ? AND (? IS NULL OR name LIKE '%' || ? || '%') ORDER BY name",
      )
      .all(a.nonprofitId, input.name_contains ?? null, input.name_contains ?? null) as { id: string; name: string }[];
    return { participants: rows };
  }

  listFunds() {
    const a = this.actor();
    authorize(a, "read");
    return { funds: this.fundSummaries(a.nonprofitId) };
  }

  getFundingSummary(input: { fund_id?: string | undefined }) {
    const a = this.actor();
    authorize(a, "read");
    let funds = this.fundSummaries(a.nonprofitId);
    if (input.fund_id) {
      funds = funds.filter((f) => f.id === input.fund_id);
      if (funds.length === 0) throw new AppError("NOT_FOUND", "Fund not found.", { fund_id: input.fund_id });
    }
    const totals = funds.reduce(
      (t, f) => ({
        allocation_cents: t.allocation_cents + f.allocation_cents,
        committed_cents: t.committed_cents + f.committed_cents,
        paid_cents: t.paid_cents + f.paid_cents,
        available_cents: t.available_cents + f.available_cents,
      }),
      { allocation_cents: 0, committed_cents: 0, paid_cents: 0, available_cents: 0 },
    );
    return {
      nonprofit_id: a.nonprofitId,
      funds,
      totals: {
        ...totals,
        allocation_usd: formatUsd(totals.allocation_cents),
        committed_usd: formatUsd(totals.committed_cents),
        paid_usd: formatUsd(totals.paid_cents),
        available_usd: formatUsd(totals.available_cents),
      },
    };
  }

  private fundSummaries(nonprofitId: string): FundDto[] {
    // One statement reads one consistent snapshot. Two separate queries could straddle a concurrent
    // approval and show the amount in neither committed nor pending (a torn read).
    const rows = this.db
      .prepare(
        `SELECT f.*,
                COALESCE((SELECT SUM(r.amount_cents) FROM assistance_requests r
                          WHERE r.fund_id = f.id AND r.status = 'Pending'), 0) AS pending_cents
         FROM funds f WHERE f.nonprofit_id = ? ORDER BY f.id`,
      )
      .all(nonprofitId) as unknown as (FundRow & { pending_cents: number })[];
    return rows.map((f) => toFundDto(f, f.pending_cents));
  }

  createRequest(input: {
    participant_id: string;
    fund_id: string;
    purpose: Purpose;
    description: string;
    amount_cents: number;
    client_request_id?: string | undefined;
  }) {
    return inWriteTransaction(this.db, () => {
      // Identity and role are checked under the same write lock as the change itself (no check-then-act gap).
      const a = this.actor();
      authorize(a, "create_request");
      if (!Number.isSafeInteger(input.amount_cents) || input.amount_cents <= 0 || input.amount_cents > MAX_AMOUNT_CENTS) {
        throw new AppError("VALIDATION_ERROR", `amount_cents must be a whole number between 1 and ${MAX_AMOUNT_CENTS}.`);
      }
      // Retry safety for creation (R12): same client_request_id + same payload returns the original.
      if (input.client_request_id) {
        const existing = this.db
          .prepare("SELECT * FROM assistance_requests WHERE nonprofit_id = ? AND client_request_id = ?")
          .get(a.nonprofitId, input.client_request_id) as RequestRow | undefined;
        if (existing) {
          const same =
            existing.participant_id === input.participant_id &&
            existing.fund_id === input.fund_id &&
            existing.purpose === input.purpose &&
            existing.description === input.description &&
            existing.amount_cents === input.amount_cents;
          if (!same) {
            throw new AppError("CONFLICT", "client_request_id was already used for a different request.", {
              request_id: existing.id,
            });
          }
          return { request: toRequestDto(existing), replayed: true };
        }
      }
      this.requireOwned("participants", input.participant_id, a.nonprofitId, "Participant");
      this.requireOwned("funds", input.fund_id, a.nonprofitId, "Fund");
      const id = `req-${randomUUID()}`;
      const at = now();
      this.db
        .prepare(
          `INSERT INTO assistance_requests
             (id, nonprofit_id, participant_id, fund_id, purpose, description, amount_cents, status, client_request_id, created_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'Pending', ?, ?, ?)`,
        )
        .run(id, a.nonprofitId, input.participant_id, input.fund_id, input.purpose, input.description,
          input.amount_cents, input.client_request_id ?? null, a.staffId, at);
      this.event(id, a, null, "Pending", at, null);
      log("info", "request.created", { request_id: id, actor: a.staffId, amount_cents: input.amount_cents });
      // Submitting does not reserve money (R4): fund totals are untouched here.
      return { request: toRequestDto(this.loadRequest(id, a.nonprofitId)), replayed: false };
    });
  }

  /**
   * Pending -> Approved and reserve the full amount, all in one write transaction (R5, R11).
   * The fund update is a guarded single statement: it only succeeds when
   * allocation - committed - paid >= amount. The CHECK constraint on funds is a second line of defence.
   */
  approveRequest(input: { request_id: string; note?: string | undefined }) {
    return inWriteTransaction(this.db, () => {
      const a = this.actor();
      authorize(a, "decide_request");
      const req = this.loadRequest(input.request_id, a.nonprofitId);
      this.requireStatus(req, "Pending", "approve");
      const res = this.db
        .prepare(
          `UPDATE funds SET committed_cents = committed_cents + ?
           WHERE id = ? AND nonprofit_id = ? AND allocation_cents - committed_cents - paid_cents >= ?`,
        )
        .run(req.amount_cents, req.fund_id, a.nonprofitId, req.amount_cents);
      if (res.changes !== 1) {
        const fund = this.db.prepare("SELECT * FROM funds WHERE id = ?").get(req.fund_id) as unknown as FundRow;
        const available = fund.allocation_cents - fund.committed_cents - fund.paid_cents;
        throw new AppError("INSUFFICIENT_FUNDS", "The fund does not have enough available money for this request.", {
          fund_id: req.fund_id,
          requested_cents: req.amount_cents,
          available_cents: available,
        });
      }
      const at = now();
      this.transition(req, "Pending", "Approved", "decided_by = ?, decided_at = ?, decision_note = ?", [a.staffId, at, input.note ?? null]);
      this.event(req.id, a, "Pending", "Approved", at, input.note ?? null);
      log("info", "request.approved", { request_id: req.id, actor: a.staffId, amount_cents: req.amount_cents });
      return this.result(req.id, a.nonprofitId);
    });
  }

  /** Pending -> Rejected. Funding unchanged (R6). */
  rejectRequest(input: { request_id: string; reason?: string | undefined }) {
    return inWriteTransaction(this.db, () => {
      const a = this.actor();
      authorize(a, "decide_request");
      const req = this.loadRequest(input.request_id, a.nonprofitId);
      this.requireStatus(req, "Pending", "reject");
      const at = now();
      this.transition(req, "Pending", "Rejected", "decided_by = ?, decided_at = ?, decision_note = ?", [a.staffId, at, input.reason ?? null]);
      this.event(req.id, a, "Pending", "Rejected", at, input.reason ?? null);
      log("info", "request.rejected", { request_id: req.id, actor: a.staffId });
      return this.result(req.id, a.nonprofitId);
    });
  }

  /** Approved -> Paid exactly once; moves the amount from committed to paid (R7). Available is unchanged. */
  recordPayment(input: { request_id: string; payment_reference?: string | undefined }) {
    return inWriteTransaction(this.db, () => {
      const a = this.actor();
      authorize(a, "record_payment");
      const req = this.loadRequest(input.request_id, a.nonprofitId);
      this.requireStatus(req, "Approved", "pay");
      const res = this.db
        .prepare(
          `UPDATE funds SET committed_cents = committed_cents - ?, paid_cents = paid_cents + ?
           WHERE id = ? AND nonprofit_id = ? AND committed_cents >= ?`,
        )
        .run(req.amount_cents, req.amount_cents, req.fund_id, a.nonprofitId, req.amount_cents);
      if (res.changes !== 1) {
        // Would mean stored totals disagree with request states. Never expected; fail closed.
        throw new AppError("INTERNAL", "Fund committed total is inconsistent with this request.");
      }
      const at = now();
      this.transition(req, "Approved", "Paid", "paid_by = ?, paid_at = ?, payment_reference = ?", [a.staffId, at, input.payment_reference ?? null]);
      this.event(req.id, a, "Approved", "Paid", at, input.payment_reference ?? null);
      log("info", "request.paid", { request_id: req.id, actor: a.staffId, amount_cents: req.amount_cents });
      return this.result(req.id, a.nonprofitId);
    });
  }

  getRequest(input: { request_id: string }) {
    const a = this.actor();
    authorize(a, "read");
    const req = this.loadRequest(input.request_id, a.nonprofitId);
    const events = this.db
      .prepare("SELECT from_status, to_status, actor_id, at, note FROM request_events WHERE request_id = ? ORDER BY id")
      .all(req.id) as { from_status: string | null; to_status: string; actor_id: string; at: string; note: string | null }[];
    return { request: toRequestDto(req), history: events };
  }

  listRequests(input: {
    status?: RequestStatus | undefined;
    fund_id?: string | undefined;
    participant_id?: string | undefined;
    limit?: number | undefined;
  }) {
    const a = this.actor();
    authorize(a, "read");
    const limit = input.limit ?? 50;
    const rows = this.db
      .prepare(
        `SELECT * FROM assistance_requests
         WHERE nonprofit_id = ?
           AND (? IS NULL OR status = ?)
           AND (? IS NULL OR fund_id = ?)
           AND (? IS NULL OR participant_id = ?)
         ORDER BY created_at DESC, id
         LIMIT ?`,
      )
      .all(
        a.nonprofitId,
        input.status ?? null, input.status ?? null,
        input.fund_id ?? null, input.fund_id ?? null,
        input.participant_id ?? null, input.participant_id ?? null,
        limit,
      ) as unknown as RequestRow[];
    return { requests: rows.map(toRequestDto) };
  }

  // ---- helpers ----

  private loadRequest(id: string, nonprofitId: string): RequestRow {
    const row = this.db
      .prepare("SELECT * FROM assistance_requests WHERE id = ? AND nonprofit_id = ?")
      .get(id, nonprofitId) as RequestRow | undefined;
    if (!row) throw new AppError("NOT_FOUND", "Assistance request not found.", { request_id: id });
    return row;
  }

  private requireOwned(table: "participants" | "funds", id: string, nonprofitId: string, label: string): void {
    const row = this.db.prepare(`SELECT 1 AS ok FROM ${table} WHERE id = ? AND nonprofit_id = ?`).get(id, nonprofitId);
    if (!row) throw new AppError("NOT_FOUND", `${label} not found.`, { id });
  }

  private requireStatus(req: RequestRow, expected: RequestStatus, verb: string): void {
    if (req.status !== expected) {
      throw new AppError("INVALID_STATE", `Cannot ${verb} a request in status ${req.status}; it must be ${expected}.`, {
        request_id: req.id,
        current_status: req.status,
      });
    }
  }

  /** Conditional status update: only moves if the row is still in `from` (compare-and-set). */
  private transition(req: RequestRow, from: RequestStatus, to: RequestStatus, setSql: string, params: (string | null)[]): void {
    const res = this.db
      .prepare(`UPDATE assistance_requests SET status = ?, ${setSql} WHERE id = ? AND status = ?`)
      .run(to, ...params, req.id, from);
    if (res.changes !== 1) {
      throw new AppError("INVALID_STATE", `Request is no longer ${from}.`, { request_id: req.id });
    }
  }

  private event(requestId: string, a: Actor, from: RequestStatus | null, to: RequestStatus, at: string, note: string | null) {
    this.db
      .prepare("INSERT INTO request_events (request_id, nonprofit_id, from_status, to_status, actor_id, at, note) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(requestId, a.nonprofitId, from, to, a.staffId, at, note);
  }

  private result(requestId: string, nonprofitId: string) {
    const req = this.loadRequest(requestId, nonprofitId);
    const fund = this.fundSummaries(nonprofitId).find((f) => f.id === req.fund_id)!;
    return { request: toRequestDto(req), fund };
  }
}
