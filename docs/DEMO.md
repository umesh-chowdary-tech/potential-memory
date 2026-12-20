# Demo

The brief asks for a reproducible MCP client demonstration. That is `scripts/demo.ts`: a plain MCP client, with no language model involved, that starts the stdio server once for each fixture identity and drives it through the protocol. It asserts every result as it goes and exits non-zero if anything deviates, so it doubles as a smoke test.

## Run it yourself
```bash
npm ci
npm run db:reset    # fresh seed data, so the numbers below match
npm run demo        # set DEMO_VERBOSE=1 to also print the raw structured results
```

## What each step shows
| Step | Who | Shows | Requirement |
|---|---|---|---|
| 1 | case worker | Tool discovery over MCP | R10 |
| 2 | case worker | Identity comes from the launcher | R1 |
| 3, 13 | case worker, finance | Funding summary | R10 |
| 4 | case worker | Submit $300.00; nothing is reserved | R4, R9 |
| 5 | case worker | Wrong role can't approve | R3 |
| 6 | program manager | Approval reserves the full amount ($9,700 left) | R5, R11 |
| 7 | program manager | A repeated approval changes nothing | R12 |
| 8 | finance | Payment moves committed to paid; available unchanged | R7 |
| 9 | finance | A payment retry changes nothing | R7, R12 |
| 10 | case worker, program manager | Overspend refused, then rejected with funding unchanged | R5, R6 |
| 11 | another nonprofit's manager | Can't see the request | R2 |
| 12 | finance | Audit history of every state change | R15 |

## Recorded run
Recorded on 2026-12-20 (Linux, Node 22.23.5) straight after `npm run db:reset`. Request ids and timestamps change on every run.
```text
$ npm run demo

1. [case worker] Discover the server's tools over MCP
   whoami, list_participants, list_funds, get_funding_summary, create_assistance_request, approve_request, reject_request, record_payment, get_request, list_requests

2. [case worker] Who am I? (identity comes from the launcher, not from tool arguments)
   Casey Worker | case_worker | Community Bridge

3. [case worker] Funding before
   Emergency Rent Fund 2026: allocation $10000.00 | committed $0.00 | paid $0.00 | available $10000.00

4. [case worker] Submit a $300.00 rent request for participant par-bridge-001 (amount sent as "300.00")
   req-3eb090eb-dfcd-4324-ba75-53b34340a080 is Pending for $300.00; submitting reserves no money

5. [case worker] Try to approve it (only program managers may)
   refused as expected -> FORBIDDEN: Role 'case_worker' may not perform 'decide_request'.

6. [program manager] Approve it: reserves the full amount atomically
   status Approved
   Emergency Rent Fund 2026: allocation $10000.00 | committed $300.00 | paid $0.00 | available $9700.00

7. [program manager] Approve it again, as a client retry would (no second reservation)
   refused as expected -> INVALID_STATE: Cannot approve a request in status Approved; it must be Pending.

8. [finance] Record the simulated payment: committed moves to paid; available is unchanged
   status Paid
   Emergency Rent Fund 2026: allocation $10000.00 | committed $0.00 | paid $300.00 | available $9700.00

9. [finance] Record the payment again (payment can succeed only once)
   refused as expected -> INVALID_STATE: Cannot pay a request in status Paid; it must be Approved.

10. [case worker + program manager] Overspend attempt: a $3,000.00 request against the $2,500.00 utility fund
   refused as expected -> INSUFFICIENT_FUNDS: The fund does not have enough available money for this request.
   then rejected: status Rejected; funding unchanged
   Utility Relief Fund 2026: allocation $2500.00 | committed $0.00 | paid $0.00 | available $2500.00

11. [program manager at Harbor Relief Network] Look up Community Bridge's request (other nonprofit)
   refused as expected -> NOT_FOUND: Assistance request not found.

12. [finance] Final request with its audit history
   2026-12-20T10:46:36.955Z  (new) -> Pending  by bridge-caseworker
   2026-12-20T10:46:36.961Z  Pending -> Approved  by bridge-manager  "Verified lease"
   2026-12-20T10:46:36.967Z  Approved -> Paid  by bridge-finance  "SIM-0001"

13. [finance] Final funding summary
   Emergency Rent Fund 2026: allocation $10000.00 | committed $0.00 | paid $300.00 | available $9700.00
   Utility Relief Fund 2026: allocation $2500.00 | committed $0.00 | paid $0.00 | available $2500.00
   Totals: committed $0.00 | paid $300.00 | available $12200.00

Demo passed: 21 checks across 13 steps.
```

## Test run (same day)
<details><summary>npm test: 42 of 42 passed (recorded on Linux before the 43rd test, the confirmation-hint check, was added)</summary>

```text
 ✓ tests/e2e.test.ts > end-to-end through MCP stdio (R1-R7, R10, R14) > discovers tools, then create -> approve -> pay -> summary with the right identities
 ✓ tests/e2e.test.ts > end-to-end through MCP stdio (R1-R7, R10, R14) > schema validation rejects bad input before any business logic
 ✓ tests/e2e.test.ts > end-to-end through MCP stdio (R1-R7, R10, R14) > tools/list advertises the dollar format so models can see it
 ✓ tests/e2e.test.ts > end-to-end through MCP stdio (R1-R7, R10, R14) > tool arguments cannot change identity (extra fields are ignored)
 ✓ tests/e2e.test.ts > end-to-end through MCP stdio (R1-R7, R10, R14) > server refuses to start with a missing or unknown identity
 ✓ tests/concurrency.test.ts > races between separate processes (R11, R12) > competing approvals against one fund never overspend it
 ✓ tests/concurrency.test.ts > races between separate processes (R11, R12) > the same request approved by several processes at once is reserved only once
 ✓ tests/concurrency.test.ts > races between separate processes (R11, R12) > approve and reject racing on one request: exactly one wins and the money matches it
 ✓ tests/concurrency.test.ts > races between separate processes (R11, R12) > a payment recorded by several processes at once is applied once
 ✓ tests/concurrency.test.ts > races between separate processes (R11, R12) > simultaneous creates with one client_request_id make exactly one request
 ✓ tests/concurrency.test.ts > races between separate processes (R11, R12) > a write that cannot get the lock in time fails as BUSY, changes nothing, and works on retry
 ✓ tests/service.test.ts > state transitions and funding math (R4-R7, R9) > R4: submitting creates a Pending request and reserves nothing
 ✓ tests/service.test.ts > state transitions and funding math (R4-R7, R9) > R5/R7: brief example - approve $300 of $10,000 leaves $9,700; paying leaves $300 paid, $0 committed, $9,700 available
 ✓ tests/service.test.ts > state transitions and funding math (R4-R7, R9) > R6: rejecting a Pending request leaves funding unchanged
 ✓ tests/service.test.ts > state transitions and funding math (R4-R7, R9) > R8: disallowed transitions are rejected and change nothing
 ✓ tests/service.test.ts > state transitions and funding math (R4-R7, R9) > R8: the database refuses edits to a submitted request's financial fields
 ✓ tests/service.test.ts > state transitions and funding math (R4-R7, R9) > R9: exact cents - many odd amounts sum exactly
 ✓ tests/service.test.ts > insufficient funding (R5) > approval beyond available fails with INSUFFICIENT_FUNDS and changes nothing
 ✓ tests/service.test.ts > insufficient funding (R5) > approving exactly the remaining balance succeeds (boundary)
 ✓ tests/service.test.ts > insufficient funding (R5) > paid money stays unavailable: approve+pay then a new approval sees the reduced balance
 ✓ tests/service.test.ts > insufficient funding (R5) > the database CHECK rule blocks overspend even if application checks were bypassed
 ✓ tests/service.test.ts > stored totals drift (G1, fail closed) > payment refuses to run if the fund's committed total no longer covers the request
 ✓ tests/service.test.ts > retries and duplicates (R12) > repeated approval: second call is INVALID_STATE and reserves nothing more
 ✓ tests/service.test.ts > retries and duplicates (R12) > payment retry: second payment is INVALID_STATE and pays nothing more
 ✓ tests/service.test.ts > retries and duplicates (R12) > create with the same client_request_id returns the original request
 ✓ tests/service.test.ts > retries and duplicates (R12) > create reusing a client_request_id with a different payload is CONFLICT
 ✓ tests/service.test.ts > roles (R3) > only case workers create
 ✓ tests/service.test.ts > roles (R3) > only program managers approve/reject; only finance pays; state unchanged on refusal
 ✓ tests/service.test.ts > roles (R3) > all roles can read
 ✓ tests/service.test.ts > nonprofit isolation (R2) > another nonprofit's request looks NOT_FOUND to every action and is unchanged
 ✓ tests/service.test.ts > nonprofit isolation (R2) > cannot create a request using another nonprofit's participant or fund
 ✓ tests/service.test.ts > nonprofit isolation (R2) > reads only show the caller's nonprofit
 ✓ tests/service.test.ts > identity and input validation (R1, R9) > missing or unknown identity is UNAUTHENTICATED
 ✓ tests/service.test.ts > identity and input validation (R1, R9) > invalid amounts are rejected without creating anything
 ✓ tests/service.test.ts > identity and input validation (R1, R9) > unknown participant / fund / request are NOT_FOUND
 ✓ tests/http.test.ts > HTTP mode (online testing) > full flow over HTTP with bearer keys and a path key
 ✓ tests/http.test.ts > HTTP mode (online testing) > rejects missing and unknown keys with 401
 ✓ tests/http.test.ts > HTTP mode (online testing) > health check is open, other paths 404
 ✓ tests/http.test.ts > HTTP mode (online testing) > rejects short keys in configuration
 ✓ tests/money.test.ts > exact money handling (R9) > parses dollar strings to exact cents
 ✓ tests/money.test.ts > exact money handling (R9) > rejects anything that is not a plain positive dollar amount
 ✓ tests/money.test.ts > exact money handling (R9) > formats cents back to dollars
 Test Files  5 passed (5)
      Tests  42 passed (42)
```
</details>
