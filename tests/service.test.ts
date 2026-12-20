import { describe, expect, it } from "vitest";
import { AppError } from "../src/errors.js";
import { baseRequest, setup, snapshot } from "./helpers/fixture.js";

function expectCode(fn: () => unknown, code: string) {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(AppError);
    expect((e as AppError).code).toBe(code);
    return e as AppError;
  }
  throw new Error(`expected ${code}, but call succeeded`);
}

const fund = (t: ReturnType<typeof setup>, id = "fund-bridge-rent") =>
  t.cw.getFundingSummary({ fund_id: id }).funds[0]!;

describe("state transitions and funding math (R4-R7, R9)", () => {
  it("R4: submitting creates a Pending request and reserves nothing", () => {
    const t = setup();
    const { request } = t.cw.createRequest(baseRequest);
    expect(request.status).toBe("Pending");
    expect(request.amount_usd).toBe("300.00");
    const f = fund(t);
    expect(f).toMatchObject({ committed_cents: 0, paid_cents: 0, available_cents: 1_000_000, pending_requests_cents: 30000 });
  });

  it("R5/R7: brief example - approve $300 of $10,000 leaves $9,700; paying leaves $300 paid, $0 committed, $9,700 available", () => {
    const t = setup();
    const { request } = t.cw.createRequest(baseRequest);
    const approved = t.pm.approveRequest({ request_id: request.id });
    expect(approved.request.status).toBe("Approved");
    expect(approved.fund).toMatchObject({ committed_cents: 30000, paid_cents: 0, available_cents: 970000 });
    const paid = t.fin.recordPayment({ request_id: request.id, payment_reference: "SIM-1" });
    expect(paid.request.status).toBe("Paid");
    expect(paid.fund).toMatchObject({ committed_cents: 0, paid_cents: 30000, available_cents: 970000, available_usd: "9700.00" });
    const hist = t.cw.getRequest({ request_id: request.id }).history.map((h) => h.to_status);
    expect(hist).toEqual(["Pending", "Approved", "Paid"]); // R15 audit trail
  });

  it("R6: rejecting a Pending request leaves funding unchanged", () => {
    const t = setup();
    const { request } = t.cw.createRequest(baseRequest);
    const before = fund(t);
    const res = t.pm.rejectRequest({ request_id: request.id, reason: "Duplicate" });
    expect(res.request.status).toBe("Rejected");
    expect(fund(t)).toMatchObject({ committed_cents: before.committed_cents, paid_cents: 0, available_cents: before.available_cents });
  });

  it("R8: disallowed transitions are rejected and change nothing", () => {
    const t = setup();
    const a = t.cw.createRequest(baseRequest).request;
    // Pending -> Paid not allowed
    let snap = snapshot(t.db);
    expectCode(() => t.fin.recordPayment({ request_id: a.id }), "INVALID_STATE");
    expect(snapshot(t.db)).toEqual(snap);
    // Rejected -> Approved / Paid not allowed
    t.pm.rejectRequest({ request_id: a.id });
    snap = snapshot(t.db);
    expectCode(() => t.pm.approveRequest({ request_id: a.id }), "INVALID_STATE");
    expectCode(() => t.fin.recordPayment({ request_id: a.id }), "INVALID_STATE");
    expect(snapshot(t.db)).toEqual(snap);
    // Approved -> Rejected not allowed
    const b = t.cw.createRequest(baseRequest).request;
    t.pm.approveRequest({ request_id: b.id });
    snap = snapshot(t.db);
    expectCode(() => t.pm.rejectRequest({ request_id: b.id }), "INVALID_STATE");
    expect(snapshot(t.db)).toEqual(snap);
  });

  it("R8: the database refuses edits to a submitted request's financial fields", () => {
    const t = setup();
    const a = t.cw.createRequest(baseRequest).request;
    expect(() => t.db.prepare("UPDATE assistance_requests SET amount_cents = 1 WHERE id = ?").run(a.id)).toThrow(/immutable/);
  });

  it("R9: exact cents - many odd amounts sum exactly", () => {
    const t = setup();
    for (let i = 0; i < 10; i++) {
      const r = t.cw.createRequest({ ...baseRequest, amount_cents: 1001 }).request; // $10.01
      t.pm.approveRequest({ request_id: r.id });
    }
    expect(fund(t)).toMatchObject({ committed_cents: 10010, committed_usd: "100.10", available_usd: "9899.90" });
  });
});

describe("insufficient funding (R5)", () => {
  it("approval beyond available fails with INSUFFICIENT_FUNDS and changes nothing", () => {
    const t = setup();
    const big = t.cw.createRequest({ ...baseRequest, fund_id: "fund-bridge-utilities", purpose: "utilities", amount_cents: 200_000 }).request;
    const tooBig = t.cw.createRequest({ ...baseRequest, fund_id: "fund-bridge-utilities", purpose: "utilities", amount_cents: 50_001 }).request;
    t.pm.approveRequest({ request_id: big.id }); // $2,000 of $2,500
    const snap = snapshot(t.db);
    const err = expectCode(() => t.pm.approveRequest({ request_id: tooBig.id }), "INSUFFICIENT_FUNDS");
    expect(err.details).toMatchObject({ requested_cents: 50_001, available_cents: 50_000 });
    expect(snapshot(t.db)).toEqual(snap);
    expect(t.pm.getRequest({ request_id: tooBig.id }).request.status).toBe("Pending");
  });

  it("approving exactly the remaining balance succeeds (boundary)", () => {
    const t = setup();
    const r = t.cw.createRequest({ ...baseRequest, fund_id: "fund-bridge-utilities", amount_cents: 250_000 }).request;
    expect(t.pm.approveRequest({ request_id: r.id }).fund.available_cents).toBe(0);
  });

  it("paid money stays unavailable: approve+pay then a new approval sees the reduced balance", () => {
    const t = setup();
    const a = t.cw.createRequest({ ...baseRequest, fund_id: "fund-bridge-utilities", amount_cents: 200_000 }).request;
    t.pm.approveRequest({ request_id: a.id });
    t.fin.recordPayment({ request_id: a.id });
    const b = t.cw.createRequest({ ...baseRequest, fund_id: "fund-bridge-utilities", amount_cents: 60_000 }).request;
    expectCode(() => t.pm.approveRequest({ request_id: b.id }), "INSUFFICIENT_FUNDS");
  });

  it("the database CHECK rule blocks overspend even if application checks were bypassed", () => {
    const t = setup();
    expect(() =>
      t.db.prepare("UPDATE funds SET committed_cents = allocation_cents + 1 WHERE id = 'fund-bridge-rent'").run(),
    ).toThrow(/CHECK constraint/);
  });
});

describe("stored totals drift (G1, fail closed)", () => {
  it("payment refuses to run if the fund's committed total no longer covers the request", () => {
    const t = setup();
    const r = t.cw.createRequest(baseRequest).request;
    t.pm.approveRequest({ request_id: r.id });
    t.db.prepare("UPDATE funds SET committed_cents = 0 WHERE id = 'fund-bridge-rent'").run(); // simulate drift
    const snap = snapshot(t.db);
    expectCode(() => t.fin.recordPayment({ request_id: r.id }), "INTERNAL");
    expect(snapshot(t.db)).toEqual(snap);
  });
});

describe("retries and duplicates (R12)", () => {
  it("repeated approval: second call is INVALID_STATE and reserves nothing more", () => {
    const t = setup();
    const r = t.cw.createRequest(baseRequest).request;
    t.pm.approveRequest({ request_id: r.id });
    const snap = snapshot(t.db);
    const err = expectCode(() => t.pm.approveRequest({ request_id: r.id }), "INVALID_STATE");
    expect(err.details).toMatchObject({ current_status: "Approved" });
    expect(snapshot(t.db)).toEqual(snap);
    expect(fund(t).committed_cents).toBe(30000);
  });

  it("payment retry: second payment is INVALID_STATE and pays nothing more", () => {
    const t = setup();
    const r = t.cw.createRequest(baseRequest).request;
    t.pm.approveRequest({ request_id: r.id });
    t.fin.recordPayment({ request_id: r.id });
    const snap = snapshot(t.db);
    const err = expectCode(() => t.fin.recordPayment({ request_id: r.id }), "INVALID_STATE");
    expect(err.details).toMatchObject({ current_status: "Paid" });
    expect(snapshot(t.db)).toEqual(snap);
    expect(fund(t)).toMatchObject({ paid_cents: 30000, committed_cents: 0 });
  });

  it("create with the same client_request_id returns the original request", () => {
    const t = setup();
    const first = t.cw.createRequest({ ...baseRequest, client_request_id: "k1" });
    const again = t.cw.createRequest({ ...baseRequest, client_request_id: "k1" });
    expect(again.replayed).toBe(true);
    expect(again.request.id).toBe(first.request.id);
    expect(t.cw.listRequests({}).requests).toHaveLength(1);
  });

  it("create reusing a client_request_id with a different payload is CONFLICT", () => {
    const t = setup();
    t.cw.createRequest({ ...baseRequest, client_request_id: "k1" });
    expectCode(() => t.cw.createRequest({ ...baseRequest, amount_cents: 999, client_request_id: "k1" }), "CONFLICT");
    expect(t.cw.listRequests({}).requests).toHaveLength(1);
  });
});

describe("roles (R3)", () => {
  it("only case workers create", () => {
    const t = setup();
    expectCode(() => t.pm.createRequest(baseRequest), "FORBIDDEN");
    expectCode(() => t.fin.createRequest(baseRequest), "FORBIDDEN");
  });

  it("only program managers approve/reject; only finance pays; state unchanged on refusal", () => {
    const t = setup();
    const r = t.cw.createRequest(baseRequest).request;
    const snap = snapshot(t.db);
    expectCode(() => t.cw.approveRequest({ request_id: r.id }), "FORBIDDEN");
    expectCode(() => t.fin.approveRequest({ request_id: r.id }), "FORBIDDEN");
    expectCode(() => t.cw.rejectRequest({ request_id: r.id }), "FORBIDDEN");
    expectCode(() => t.fin.rejectRequest({ request_id: r.id }), "FORBIDDEN");
    expect(snapshot(t.db)).toEqual(snap);
    t.pm.approveRequest({ request_id: r.id });
    const snap2 = snapshot(t.db);
    expectCode(() => t.cw.recordPayment({ request_id: r.id }), "FORBIDDEN");
    expectCode(() => t.pm.recordPayment({ request_id: r.id }), "FORBIDDEN");
    expect(snapshot(t.db)).toEqual(snap2);
  });

  it("all roles can read", () => {
    const t = setup();
    const r = t.cw.createRequest(baseRequest).request;
    for (const s of [t.cw, t.pm, t.fin]) {
      expect(s.getRequest({ request_id: r.id }).request.id).toBe(r.id);
      expect(s.listRequests({}).requests).toHaveLength(1);
      expect(s.listFunds().funds.length).toBe(2);
      expect(s.listParticipants({}).participants.length).toBe(3);
    }
  });
});

describe("nonprofit isolation (R2)", () => {
  it("another nonprofit's request looks NOT_FOUND to every action and is unchanged", () => {
    const t = setup();
    const r = t.cw.createRequest(baseRequest).request;
    const snap = snapshot(t.db);
    expectCode(() => t.harborCw.getRequest({ request_id: r.id }), "NOT_FOUND");
    expectCode(() => t.harborPm.approveRequest({ request_id: r.id }), "NOT_FOUND");
    expectCode(() => t.harborPm.rejectRequest({ request_id: r.id }), "NOT_FOUND");
    expect(t.harborCw.listRequests({}).requests).toHaveLength(0);
    t.pm.approveRequest({ request_id: r.id });
    expectCode(() => t.harborFin.recordPayment({ request_id: r.id }), "NOT_FOUND");
    expect(snapshot(t.db).funds).not.toEqual(snap.funds); // only bridge's own approval changed funds
  });

  it("cannot create a request using another nonprofit's participant or fund", () => {
    const t = setup();
    expectCode(() => t.harborCw.createRequest({ ...baseRequest, fund_id: "fund-harbor-transport" }), "NOT_FOUND"); // bridge participant
    expectCode(() => t.harborCw.createRequest({ ...baseRequest, participant_id: "par-harbor-001" }), "NOT_FOUND"); // bridge fund
    expect(t.harborCw.listRequests({}).requests).toHaveLength(0);
  });

  it("reads only show the caller's nonprofit", () => {
    const t = setup();
    expect(t.harborCw.listFunds().funds.map((f) => f.id)).toEqual(["fund-harbor-transport"]);
    expect(t.harborCw.listParticipants({}).participants.every((p) => p.id.startsWith("par-harbor"))).toBe(true);
    expectCode(() => t.harborCw.getFundingSummary({ fund_id: "fund-bridge-rent" }), "NOT_FOUND");
  });
});

describe("identity and input validation (R1, R9)", () => {
  it("missing or unknown identity is UNAUTHENTICATED", () => {
    const t = setup();
    expectCode(() => t.as(undefined).listFunds(), "UNAUTHENTICATED");
    expectCode(() => t.as("").listFunds(), "UNAUTHENTICATED");
    expectCode(() => t.as("nobody").whoami(), "UNAUTHENTICATED");
  });

  it("invalid amounts are rejected without creating anything", () => {
    const t = setup();
    for (const amount_cents of [0, -100, 10.5, Number.NaN, 100_000_001]) {
      expectCode(() => t.cw.createRequest({ ...baseRequest, amount_cents }), "VALIDATION_ERROR");
    }
    expect(t.cw.listRequests({}).requests).toHaveLength(0);
  });

  it("unknown participant / fund / request are NOT_FOUND", () => {
    const t = setup();
    expectCode(() => t.cw.createRequest({ ...baseRequest, participant_id: "par-x" }), "NOT_FOUND");
    expectCode(() => t.cw.createRequest({ ...baseRequest, fund_id: "fund-x" }), "NOT_FOUND");
    expectCode(() => t.pm.approveRequest({ request_id: "req-x" }), "NOT_FOUND");
  });
});
