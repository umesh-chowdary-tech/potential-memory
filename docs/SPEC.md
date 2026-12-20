# Community Bridge MCP Server: Specification

Status: **v1.4, 2026-12-20.** The initial design was written and approved before any code, on 2026-12-19, in the planning session (`docs/design/system-design.md`, `docs/DECISIONS.md`). This document formalises it with requirement IDs and acceptance criteria. Every later change is logged in section 11 with its reason.

## 1. Users, workflow, goals
- **Roles, per nonprofit:** a case worker submits requests, a program manager approves or rejects them, and finance records simulated payments. All three read.
- **Workflow:** submit a request for an existing participant against a fund → approve (reserves the money) or reject → record payment (committed becomes paid) → read requests and funding summaries.
- **Goals:** no overspending, no duplicate financial effects, no access outside the caller's nonprofit, and usable from any MCP client.
- **Non-goals:** UI, OAuth implementation, hosting, real payments, partial payments, refunds, cancellations, participant intake, MCP resources and prompts.

## 2. Requirements
| ID | Requirement |
|----|-------------|
| R1 | Caller identity comes only from the launcher (`COMMUNITY_BRIDGE_STAFF_ID`) and is resolved on the server to a role and nonprofit. A missing or unknown identity is rejected: the server refuses to start, and every call re-checks. |
| R2 | Every read and write is scoped to the caller's nonprofit. Another nonprofit's records return `NOT_FOUND`, so their existence doesn't leak. |
| R3 | Role matrix: every role reads; `case_worker` creates; `program_manager` approves and rejects; `finance` pays. Anything else is `FORBIDDEN`. |
| R4 | Create: the participant and fund must belong to the caller's nonprofit. The request starts `Pending`, and no money is reserved. |
| R5 | Approve: `Pending → Approved` and fund `committed += amount` in one transaction, only if `available >= amount`; otherwise `INSUFFICIENT_FUNDS`. |
| R6 | Reject: `Pending → Rejected`. Funding is unchanged. |
| R7 | Pay: `Approved → Paid`, at most once. Fund `committed −= amount` and `paid += amount`, so available is unchanged. |
| R8 | No other transitions exist, and requests can't be edited after submission (there's no edit tool, and a DB trigger blocks edits). A failed action leaves state unchanged. |
| R9 | Money: tools take US dollar strings (`"300.00"`, at most 2 decimals, 0.01 to 1,000,000.00) and store integer cents. No floating point anywhere. |
| R10 | Tools are discoverable, with validated inputs and declared output schemas, covering participants, funds, create, approve, reject, pay, get and list requests, and the funding summary. |
| R11 | Competing approvals can't overspend a fund, including across separate server processes sharing the database. |
| R12 | Retries cause no duplicate effects. A repeated approve, reject or pay returns `INVALID_STATE`. Create accepts an optional `client_request_id` that returns the original request on replay. |
| R13 | Storage is a persistent local SQLite file. Seed and reset is a separate command from startup. |
| R14 | Logs go to stderr as JSON lines. stdout carries only MCP protocol messages. |
| R15 | Every state change writes an audit event: who, when, from-status → to-status, and the note. |

## 3. Business behaviour
- **States:** `Pending → Approved | Rejected`, then `Approved → Paid`. `Rejected` and `Paid` are final.
- **Budget math** per fund, stored totals in integer cents:
  - `available = allocation − committed − paid`
  - Approve: `committed += amount`, guarded by `WHERE allocation − committed − paid >= amount`.
  - Pay: `committed −= amount; paid += amount`, guarded by `WHERE committed >= amount`.
  - DB rules: `CHECK (committed + paid <= allocation)`, `committed >= 0`, `paid >= 0`.
- **Worked example (from the brief):** approving $300 on a $10,000 fund leaves $9,700 available. Paying it leaves $300 paid, $0 committed and $9,700 available.
- **Atomicity (R11):** each write runs in `BEGIN IMMEDIATE`, which takes SQLite's write lock up front, so writers in any process are serialised. `busy_timeout=5000` makes them wait instead of failing; a writer still waiting after 5 s gets `BUSY` with `details.retryable: true`, and nothing has changed. Inside the transaction, the caller's identity and role are checked first, then the status update only matches `WHERE status = 'Pending'` (compare-and-set), and the fund update is a single guarded statement. The CHECK constraint is the last line of defence.
- **Retries:** approve, reject or pay on a request that isn't in the required state returns `INVALID_STATE` with `details.current_status`, so a client that lost a response can see its earlier call succeeded. Create with a reused `client_request_id` and the same payload returns the original with `replayed: true`. A different payload returns `CONFLICT`.
- **Validation:** ids are 1 to 100 characters. `purpose` is `rent`, `utilities`, `transportation` or `other`. `description` is 1 to 500 characters after trimming. Notes are at most 500 characters.

## 4. Data model
`nonprofits(id, name)` · `staff(id, nonprofit_id, name, role)` · `participants(id, nonprofit_id, name)` · `funds(id, nonprofit_id, name, allocation_cents, committed_cents, paid_cents)` · `assistance_requests(id, nonprofit_id, participant_id, fund_id, purpose, description, amount_cents, status, client_request_id, created_by/at, decided_by/at, decision_note, paid_by/at, payment_reference)` with `UNIQUE(nonprofit_id, client_request_id)` · `request_events(request_id, nonprofit_id, from_status, to_status, actor_id, at, note)`.
Every business row carries `nonprofit_id`, which is the ownership boundary.

## 5. MCP tools
Results are returned as `structuredContent` that matches each tool's declared `outputSchema`. Money is returned both as `*_cents` integers and as `*_usd` strings.
Errors return `isError: true` with the text `{"error":{"code","message","details"}}`. The codes are `UNAUTHENTICATED`, `FORBIDDEN`, `NOT_FOUND`, `VALIDATION_ERROR`, `INVALID_STATE`, `INSUFFICIENT_FUNDS`, `CONFLICT`, `BUSY` (retryable; nothing changed) and `INTERNAL`. Input that fails the schema is rejected by the SDK before any business logic runs.

| Tool | Role | Input | Side effects |
|------|------|-------|--------------|
| `whoami` | any | – | none |
| `list_participants` | any | `name_contains?` | none |
| `list_funds` | any | – | none |
| `get_funding_summary` | any | `fund_id?` | none |
| `create_assistance_request` | case_worker | `participant_id, fund_id, purpose, description, amount ("300.00"), client_request_id?` | new Pending request + audit event |
| `approve_request` | program_manager | `request_id, note?` | Approved + fund committed + audit event |
| `reject_request` | program_manager | `request_id, reason?` | Rejected + audit event |
| `record_payment` | finance | `request_id, payment_reference?` | Paid + committed→paid + audit event |
| `get_request` | any | `request_id` | none; returns the status history |
| `list_requests` | any | `status?, fund_id?, participant_id?, limit? (1–200)` | none |

## 6. Permissions
- **Who is calling:** the launcher picks a fixture staff id. The server looks it up on every call and never reads identity from tool arguments, prompts or stored text, so none of those can grant permissions.
- **What they may do:** the R3 matrix is checked first in every write.
- **Whose data:** every query filters by the caller's `nonprofit_id`. Ids from another nonprofit behave exactly like ids that don't exist.

## 7. Acceptance criteria (each is an automated test)
- **AC1** Creating a $300 request gives Pending, the fund unchanged, and `pending_requests_cents = 30000`.
- **AC2** Approving $300 on $10,000 leaves $9,700 available. Paying it gives $300 paid, $0 committed and $9,700 available.
- **AC3** Approving $500.01 with $500.00 available gives `INSUFFICIENT_FUNDS` and nothing changes. Approving exactly the remaining balance succeeds.
- **AC4** A second approve or a second payment gives `INVALID_STATE`, and the totals don't change.
- **AC5** Any write by the wrong role gives `FORBIDDEN`, and nothing changes.
- **AC6** Another nonprofit's request, fund or participant gives `NOT_FOUND`, and nothing changes.
- **AC7** A missing or unknown identity gives `UNAUTHENTICATED`, and the server process exits with code 2.
- **AC8** `"300"` is stored as $300.00. `"0"`, `"-5"`, `"12.345"`, `"1,000.00"`, `"$300"` and amounts over $1,000,000.00 are rejected, and nothing is created.
- **AC9** When 10 processes race to approve $400 each on a $2,500 fund, exactly 6 succeed and committed is $2,400.
- **AC10** When 6 processes race to approve the same request, exactly 1 succeeds.
- **AC11** Racing processes released together: approve against reject on one request lets exactly one win, and the fund matches the winner. 6 payments of one request pay it once. 6 creates with one `client_request_id` make one request.
- **AC12** A write that can't get the write lock in time returns `BUSY`, changes nothing, and succeeds when retried.

## 8. Implementation plan and verification gates
| Task | Depends on | Done when (gate) |
|---|---|---|
| T1 Spec and acceptance criteria | – | Every brief requirement maps to an R-id; reviewed against the brief |
| T2 Schema, DB rules, seed/reset command | T1 | `db:reset` seeds 2 nonprofits; tests prove the CHECK rule and the immutability trigger |
| T3 Identity and permissions | T2 | R1 to R3 tests pass |
| T4 Service: create, approve, reject, pay, reads | T3 | R4 to R9, R12 and R15 tests pass, each failure case proving state is unchanged (snapshot compare) |
| T5 Concurrency | T4 | Multi-process race tests, released together, pass; mutation checks (remove the guard; plant a check-then-act bug) make them fail |
| T6 MCP layer (stdio) | T4 | End-to-end tests over stdio cover discovery, the full flow, schema errors and identity |
| T7 Demo, docs, traceability | T6 | `npm run demo` reproduces AC2; the README maps every R-id to code and tests |
| T8 Clean-checkout check | T7 | Fresh copy: `npm ci`, `db:reset`, `test` and `demo` all pass |
| T9 HTTP mode (optional, test only) | T6 | HTTP tests pass and `live-check` passes against a running server |

**Delegating to an AI coding agent.** Give it one task at a time, with that task's R-ids, the relevant spec sections, and the gate as its definition of done. It may not edit the spec or weaken a test to get to green; a spec change needs a revision-log entry with its reason. Review means reading the diff against the R-ids, checking that every write path has role and tenant checks, running the gates yourself, and proving that safety tests can fail (mutation check). Keep short notes of prompts, results and how each was verified.

## 9. Production security (HTTP + OAuth, not implemented)
- **Transport:** serve the MCP Streamable HTTP transport behind TLS as an OAuth 2.1 protected resource, and publish protected-resource metadata that points to the organisation's existing authorization server.
- **Token validation:** require `Authorization: Bearer` on every request. Validate the JWT signature against the provider's JWKS (or introspect an opaque token), plus `iss`, `aud` (this server's resource URI), `exp`/`nbf` and the required scopes.
- **Caller mapping:** map the token's `sub` to a staff membership row (nonprofit and role) in our own database, built per request in place of the env-based `resolveActor`. The service layer doesn't change. Never trust a role or nonprofit sent in tool arguments.
- **Hardening:** reject tokens issued for another audience (no token passthrough), validate `Origin`, rate-limit per client, and log auth failures.
- **The repo's HTTP mode is not this:** its static per-identity keys are a test-only stand-in.

## 10. Open questions and assumptions
| Question | Assumption used |
|---|---|
| Can a staff member hold several roles or nonprofits? | One role in one nonprofit |
| Must a rejection have a reason? | Optional |
| Do fund allocations change during the year? | Fixed; no tool for it |
| What is the largest single request? | $1,000,000.00 |
| Must the purpose match the fund (rent from a rent fund)? | Not enforced |
| Should duplicate requests for the same need be detected? | Not in v1 |
| Should large approvals need a second approver? | Not in v1 |

## 11. Revision log
| Version | Date | Change | Reason |
|---|---|---|---|
| Design | 2026-12-19 | Initial design approved: stored totals (option A over computed totals), decisions D1 to D8 | Planning session, before any code |
| v1 | 2026-12-20 | This spec with R-ids and ACs, written with the v1 build | Formalise the design for the build and tests |
| v1 | 2026-12-20 | Deviations from the design: `node:sqlite` instead of better-sqlite3; a 10-line stderr logger instead of pino | No native build step, so it installs anywhere Node 22.13+ runs; fewer dependencies, and the stdout guarantee is the same |
| v1 | 2026-12-20 | Tool names: `create_request` → `create_assistance_request`, `get_fund_summary` → `get_funding_summary`; error `INVALID_TRANSITION` → `INVALID_STATE` (same meaning, still carries `current_status`) | Clearer names for tool selection by models; matches the brief's wording |
| v1 | 2026-12-20 | Added optional `client_request_id` on create (the design deferred idempotency keys) | Creating is the one action a blind retry would duplicate |
| v1.1 | 2026-12-20 | Optional Streamable HTTP mode with a static access key per identity | Lets remote MCP clients try the server. Test only, not OAuth, outside the brief's scope |
| v1.2 | 2026-12-20 | Amount input changed from `amount_cents` integers back to the design's dollar strings (`"300.00"`) | The failure review showed that a model sending `300`, meaning $300, created a $3.00 request |
| v1.2 | 2026-12-20 | The server refuses to start on an empty database and says to run `npm run db:reset` | It previously reported "unknown identity", which hid the real cause |
| v1.3 | 2026-12-20 | Race tests start every process together (a start barrier) and cover approve against reject, double payment and duplicate create (AC11) | A planted check-then-act bug slipped past the old test in 1 run of 3, because processes often ran one after another. Now it's caught in 5 of 5 |
| v1.3 | 2026-12-20 | Identity and role checked inside the write transaction; fund summary read in one statement; `busy_timeout` set before the WAL setting | A review of every concurrent path found a check-then-act gap, a torn read (an amount in neither committed nor pending), and "database is locked" when a server started as another shut down (5 of 8 test runs) |
| v1.3 | 2026-12-20 | New error code `BUSY` (retryable) when the write lock can't be taken within 5 s (AC12) | It surfaced as `INTERNAL`; the benchmark hit it with 16 processes writing at once |
| v1.3 | 2026-12-20 | Indexes on requests (nonprofit, created_at) and (fund, status, amount); `npm run bench` | At 100,000 requests, `list_requests` went from 71 ms to 0.3 ms and the funding summary from 11 ms to 4.5 ms |
| v1.4 | 2026-12-20 | `approve_request`, `reject_request` and `record_payment` carry `destructiveHint: true` | They can't be undone (no cancel or refund tool), so clients that honour the hint ask a person first. Closes part of the prompt-injection limitation |
