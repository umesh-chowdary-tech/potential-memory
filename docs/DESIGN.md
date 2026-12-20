# Approach, design decisions, assumptions and limitations

## Approach
```
MCP client (Claude Desktop, demo script, tests)
   │  JSON-RPC over stdio  (Streamable HTTP in the test-only HTTP mode)
   ▼
src/index.ts · src/http.ts   transport, and who is calling (env var, or access key in HTTP mode)
src/server.ts                tool definitions: zod input/output schemas, error mapping
src/service.ts               business rules: roles, tenant scoping, state machine, money
src/db.ts                    SQLite schema and rules (CHECK, immutability trigger), write transactions
   ▼
SQLite file (WAL), shared by every server process
```
An MCP client launches one stdio server process per configured identity, so two staff members means two processes writing the same file. That's why overspend protection lives **in the database**, not in process memory. The layers are thin, and each business rule lives in exactly one place (`service.ts`). That makes a requirement easy to trace in review and quick to change.

## Key design decisions
| # | Decision | Why | Trade-off |
|---|---|---|---|
| 1 | Store `committed` and `paid` totals on each fund; compute `available` | Constant-time checks; easy to read and trace | Totals could drift from the requests. Mitigated by the DB CHECK rule and the fail-closed payment guard; a reconciliation job is future work |
| 2 | Approval is one `BEGIN IMMEDIATE` transaction: a status update that only matches Pending, a guarded fund update (`available >= amount`), and an audit row | Serialises writers across processes; identity, role and balance are all checked under the lock, so there's no gap between a check and the write | SQLite allows one writer at a time for the whole file: about 2,900 writes a second in one process, far more than this workload needs ([BENCHMARK.md](BENCHMARK.md)) |
| 3 | DB rules as a second line of defence: `committed + paid <= allocation`, non-negative integer cents, a trigger that blocks edits | Holds even with an app bug or a manual edit | A DB-level violation surfaces as a generic `INTERNAL` error |
| 4 | Dollar strings at the tool boundary, integer cents inside | Exact; no floats; a model can't confuse cents with dollars | Callers must send `"300.00"`, not `300` |
| 5 | Identity from the launcher (env var; access key in HTTP mode), re-read on every call | Arguments and stored text can't grant permissions; removals and role changes apply on the next call | One identity per stdio process |
| 6 | Another nonprofit's records return `NOT_FOUND` | Existence doesn't leak | A less helpful error for honest mistakes |
| 7 | A repeated approve, reject or pay returns `INVALID_STATE` with `current_status`, never a silent success | The caller always sees the real state; money never moves twice | A retry after a lost response looks like an error |
| 8 | Optional `client_request_id` makes create safe to retry | Creating is the only action a blind retry would duplicate | Without the key, a retry still duplicates |
| 9 | JSON logs to stderr only | One stray `console.log` would break the stdio protocol | – |
| 10 | Built-in `node:sqlite` | No native build step, so `npm ci` works anywhere Node 22.13+ runs | Still flagged experimental in Node 22 (warning silenced) |
| 11 | HTTP mode: stateless Streamable HTTP, one random key per identity | Lets remote MCP clients try the server; stateless scales simply | Not OAuth. Keys in URLs leak easily, so it's for testing only |

## Assumptions
One role in one nonprofit per staff member. Rejection reasons are optional. Fund allocations are fixed. The largest single request is $1,000,000. There are no eligibility, duplicate-need or fund/purpose checks. USD only, with simulated payments. The open questions behind these are in SPEC section 10.

## Validation approach
| Layer | What it proves | Where |
|---|---|---|
| Service tests on a real SQLite file (no mocks) | Every rule, and that each failed action leaves the DB exactly as it was (snapshot compare) | `tests/service.test.ts` |
| Money tests | Exact parsing and formatting; bad formats rejected | `tests/money.test.ts` |
| Race tests with real OS processes, released together by a start barrier | Competing approvals never overspend; one request is approved, decided or paid only once; a duplicate create makes one request; a lock timeout returns `BUSY` and changes nothing | `tests/concurrency.test.ts` |
| Mutation checks | The race tests can catch real bugs: removing the `available >= amount` guard fails them, and a planted check-then-act bug is caught in 5 of 5 runs (2 of 3 before the start barrier) | Run by hand on 2026-12-20 |
| Benchmark | Throughput, waiting time and where it stops scaling, with up to 16 processes and 100,000 requests; totals checked after each run | `npm run bench`, [BENCHMARK.md](BENCHMARK.md) |
| End-to-end over MCP stdio | Discovery, schemas, the full flow with three identities, wrong role, other nonprofit, startup refusal | `tests/e2e.test.ts` |
| HTTP mode | Bearer and path keys, 401s, the full flow over HTTP; 25 checks against a running server | `tests/http.test.ts`, `scripts/live-check.ts` |
| Demo | Reproduces the brief's worked example through a real MCP client | `scripts/demo.ts` |
| Clean checkout | Unzip, `npm ci`, `db:reset`, `test` and `demo` all pass on a fresh copy | Done before each hand-off |

**Coverage** (v8, in-process code only): 84% of statements overall; `service.ts` 99% and `money.ts` 100%. `index.ts` shows 0% because it only runs inside the e2e tests' child processes. The one uncovered line in `service.ts` is a defensive branch that can't be reached while the transaction holds the write lock.

## Known limitations and next priorities
1. **Confidentiality.** Every tool result reaches the AI model in full, including participant names and free-text descriptions. There's no field classification, masking or read audit. *Next:* trim list outputs to ids, status and amounts; mask names; screen descriptions for restricted data; log reads.
2. **Prompt injection.** Text written by one user (descriptions, notes) reaches another user's assistant unlabelled. Approve, reject and pay are marked `destructiveHint: true`, so clients that honour the hint ask a person before running them, but a client may ignore it. *Next:* label user text as untrusted in tool results.
3. **Retries.** A create without `client_request_id` duplicates. A call that waits over 5 s for the write lock returns `BUSY` (nothing changed); the client has to retry it.
4. **Business rules not covered:** duplicate requests for the same need, fund/purpose mismatch, approval thresholds, and cancellations or refunds (out of scope).
5. **Scale and platform.** A SQLite file has one write lock and lives on one machine, so it can't be shared by servers on different machines. Adding processes doesn't add write throughput, and with many busy writers an unlucky call can wait up to 5 s, because SQLite's lock isn't a queue. One HTTP-mode process tops out at about 450 to 700 calls a second. `list_requests` can't page past the newest 200. There are no backups, rate limits, timeouts, metrics or alerts. *Production:* Postgres (row locks, so different funds are approved in parallel; row-level security), several stateless instances behind a load balancer, OAuth (SPEC section 9), a gateway for rate limits, and a cursor on `list_requests`. Measurements are in [BENCHMARK.md](BENCHMARK.md).
6. **HTTP mode (test only).** Keys sit in URLs and never expire. The hosted copy (https://community-bridge-mcp.onrender.com) reseeds its data on every restart, and on its free plan takes about 20 s to wake after a quiet spell.
7. **Not run:** tests on macOS. Developed and tested on Linux (Node 22.23.5), then tested on Windows 10 (Node 22.24.0).
