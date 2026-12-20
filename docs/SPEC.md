# Community Bridge MCP Server — Specification (v1)

Status: initial spec for v1, written from the take-home brief and the approved "stored totals" design.
Revisions are logged at the bottom.

## 1. Users, goals, non-goals
- **Case worker** submits assistance requests. **Program manager** approves/rejects. **Finance** records simulated payments. All three read.
- Goal: prevent overspending, duplicate financial effects, and cross-nonprofit access, via MCP tools usable by any MCP client.
- Non-goals: UI, OAuth implementation, hosting, real payments, partial payments/refunds/cancellation, participant intake, MCP resources/prompts.

## 2. Requirements
| ID | Requirement |
|----|-------------|
| R1 | Caller identity comes only from the launcher (`COMMUNITY_BRIDGE_STAFF_ID`), resolved server-side to role + nonprofit. Missing/unknown identity is rejected (server refuses to start; each call re-checks). |
| R2 | Every read and write is scoped to the caller's nonprofit. Other nonprofits' records return `NOT_FOUND` (existence is not leaked). |
| R3 | Role matrix: all roles read; `case_worker` creates; `program_manager` approves/rejects; `finance` pays. Otherwise `FORBIDDEN`. |
| R4 | Create: participant and fund must belong to the caller's nonprofit; request starts `Pending`; no money is reserved. |
| R5 | Approve: `Pending → Approved` and fund `committed += amount` in one transaction, only if `available >= amount`, else `INSUFFICIENT_FUNDS`. |
| R6 | Reject: `Pending → Rejected`; funding unchanged. |
| R7 | Pay: `Approved → Paid` once; fund `committed -= amount, paid += amount`; available unchanged. |
| R8 | No other transitions; requests are not editable after submission (no edit tool + DB trigger). Failed actions leave state unchanged. |
| R9 | Money is positive integer cents (USD), 1..100,000,000; no floats anywhere. |
| R10 | Discoverable tools with validated inputs and declared output schemas (participants, funds, create, approve, reject, pay, get/list requests, funding summary). |
| R11 | Competing approvals cannot overspend a fund, including across separate server processes sharing the DB. |
| R12 | Retries cause no duplicate effects: repeated approve/pay return `INVALID_STATE`; create accepts an optional `client_request_id` that replays the original. |
| R13 | Persistent local SQLite storage; seed/reset is a separate command from startup. |
| R14 | Logs go to stderr as JSON lines; stdout carries only MCP protocol. |
| R15 | Every state change writes an audit event (who, when, from → to, note). |

## 3. Business behaviour
States: `Pending → Approved | Rejected`, `Approved → Paid`. `Rejected` and `Paid` are terminal.

Budget math per fund (stored totals, integer cents):
- `available = allocation − committed − paid`
- approve: `committed += amount` (guarded `WHERE allocation − committed − paid >= amount`)
- pay: `committed −= amount; paid += amount` (guarded `WHERE committed >= amount`)
- DB rule: `CHECK (committed + paid <= allocation)`, `committed >= 0`, `paid >= 0`.

Example (brief): $10,000 fund, approve $300 → available $9,700. Pay → paid $300, committed $0, available $9,700.

Atomicity (R11): each write runs in `BEGIN IMMEDIATE`, which takes SQLite's write lock up front so concurrent writers (even in other processes) are serialized; `busy_timeout=5000` makes them wait instead of failing. Inside, the request status update is a compare-and-set (`WHERE status = 'Pending'`) and the fund update is a guarded single statement. The CHECK constraint is the last line of defence.

Retry behaviour: approve/reject/pay on a request not in the required state returns `INVALID_STATE` with `details.current_status`, so a client that lost a response can tell its earlier call succeeded. Create with a reused `client_request_id` and identical payload returns the original with `replayed: true`; with a different payload it returns `CONFLICT`.

## 4. Data model
`nonprofits(id, name)`; `staff(id, nonprofit_id, name, role)`; `participants(id, nonprofit_id, name)`;
`funds(id, nonprofit_id, name, allocation_cents, committed_cents, paid_cents)`;
`assistance_requests(id, nonprofit_id, participant_id, fund_id, purpose, description, amount_cents, status, client_request_id, created_by/at, decided_by/at, decision_note, paid_by/at, payment_reference)` with `UNIQUE(nonprofit_id, client_request_id)`;
`request_events(request_id, nonprofit_id, from_status, to_status, actor_id, at, note)`.
Every business row carries `nonprofit_id`; ownership is checked on every query.

## 5. MCP tools
All outputs are `structuredContent` matching the declared `outputSchema`; money is returned as `*_cents` integers plus `*_usd` strings.
Errors return `isError: true` with text `{"error":{"code","message","details"}}`. Codes: `UNAUTHENTICATED, FORBIDDEN, NOT_FOUND, VALIDATION_ERROR, INVALID_STATE, INSUFFICIENT_FUNDS, CONFLICT, INTERNAL`. Schema-invalid input is rejected by the SDK before business logic.

| Tool | Role | Input | Side effects |
|------|------|-------|--------------|
| `whoami` | any | – | none |
| `list_participants` | any | `name_contains?` | none |
| `list_funds` | any | – | none |
| `get_funding_summary` | any | `fund_id?` | none |
| `create_assistance_request` | case_worker | `participant_id, fund_id, purpose(rent/utilities/transportation/other), description(1–500), amount_cents, client_request_id?` | new Pending request + audit event |
| `approve_request` | program_manager | `request_id, note?` | Approved + fund committed + audit |
| `reject_request` | program_manager | `request_id, reason?` | Rejected + audit |
| `record_payment` | finance | `request_id, payment_reference?` | Paid + committed→paid + audit |
| `get_request` | any | `request_id` | none (returns history) |
| `list_requests` | any | `status?, fund_id?, participant_id?, limit?(1–200)` | none |

## 6. Acceptance criteria (each is an automated test)
- AC1 Create $300 → Pending, fund unchanged, `pending_requests_cents = 30000`.
- AC2 Approve $300 on $10,000 → available $9,700; pay → paid $300, committed $0, available $9,700.
- AC3 Approve $500.01 when $500.00 available → `INSUFFICIENT_FUNDS`, nothing changes; exact remaining balance succeeds.
- AC4 Second approve / second payment → `INVALID_STATE`, totals unchanged.
- AC5 Wrong role on any write → `FORBIDDEN`, nothing changes.
- AC6 Other nonprofit's request/fund/participant → `NOT_FOUND`, nothing changes.
- AC7 Missing/unknown identity → `UNAUTHENTICATED`; server process exits with code 2.
- AC8 Amount 0, negative, fractional, NaN, > $1M → rejected.
- AC9 10 processes race to approve $400 each on a $2,500 fund → exactly 6 succeed, committed = $2,400.
- AC10 6 processes race to approve the same request → exactly 1 succeeds.

## 7. Production security (HTTP + OAuth, not implemented)
Serve the MCP Streamable HTTP transport behind TLS as an OAuth 2.1 protected resource: publish protected-resource metadata pointing to the existing authorization server; require `Authorization: Bearer` on every request; validate the JWT signature against the provider's JWKS, plus `iss`, `aud` (this server's resource URI), `exp`/`nbf` and required scopes (or introspect opaque tokens). Map the token `sub` to a staff membership row (nonprofit + role) in our own database; never trust role/nonprofit claims from tool arguments. Replace the env-based `resolveActor` with a per-request actor built from the validated token; the service layer is unchanged. Reject tokens not issued for this audience (no token passthrough), log auth failures, and rate-limit.

## 8. Open questions / assumptions
- Can one staff member hold several roles or nonprofits? Assumed one role in one nonprofit.
- Should rejection require a reason? Assumed optional.
- Are fund allocations ever changed mid-year? Assumed fixed; no tool.
- Max single request? Assumed $1,000,000.
- Should a request's participant be checked for eligibility or duplicate open requests? Assumed no.

## 9. Revision log
- v1 (initial): as above.
