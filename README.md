# Community Bridge MCP Server

A headless MCP server (TypeScript, stdio) for emergency-assistance funding at two fictional nonprofits. Case workers submit requests, program managers approve or reject them, finance records simulated payments, and every role can read requests and funding summaries. Approval reserves money atomically, so competing approvals can't overspend a fund, and staff only ever see their own nonprofit's data.

## Where each part of the submission is
| Expectation | Where |
|---|---|
| Technical specification / approach | [docs/SPEC.md](docs/SPEC.md): requirements R1 to R15, behaviour, data model, tools, permissions, acceptance criteria, implementation plan, production auth, revision log. [docs/DESIGN.md](docs/DESIGN.md): approach. |
| Working solution | `src/` (run instructions below); demo: `npm run demo`, with a recorded run in [docs/DEMO.md](docs/DEMO.md) |
| Automated tests | `tests/`: 43 tests (see [Tests and results](#tests-and-results)); benchmark: `npm run bench`, results in [docs/BENCHMARK.md](docs/BENCHMARK.md) |
| Setup and run instructions | [below](#setup) |
| Assumptions, limitations, design decisions | [docs/DESIGN.md](docs/DESIGN.md) |
| How AI was used | [below](#how-ai-was-used) |

## Setup
You need Node.js **22.13 or newer**, because the server uses the built-in `node:sqlite` (developed on 22.23.5). Dependencies are pinned exactly in `package.json` and `package-lock.json`.
```bash
npm ci               # install the pinned dependencies
npm run db:reset     # create and seed data/community-bridge.db; separate from startup, run again any time to reset
npm test             # 43 tests (about 6 s on Linux, 35 to 45 s on Windows, where starting processes is slower)
npm run demo         # MCP client demo: discover tools, create -> approve -> pay -> funding summary
npm run typecheck
npm run test:coverage
npm run bench        # optional, about 75 s: throughput, latency and where it stops scaling
```

## Run the server
The server speaks MCP over stdin/stdout, acting as one fixture identity:
```bash
COMMUNITY_BRIDGE_STAFF_ID=bridge-manager npm start                 # bash
$env:COMMUNITY_BRIDGE_STAFF_ID="bridge-manager"; npm start         # PowerShell
```
Settings: `COMMUNITY_BRIDGE_STAFF_ID` (required), `COMMUNITY_BRIDGE_DB` (default `data/community-bridge.db`) and `LOG_DEBUG=1`. A missing or unknown identity, or a database that hasn't been seeded, stops the server with a clear error on stderr.

**From Claude Desktop or another MCP client:** run `npm run build` once, then add one entry per identity, using absolute paths (on Windows, for example `C:\\Users\\you\\community-bridge-mcp\\dist\\index.js`):
```json
{
  "mcpServers": {
    "community-bridge-manager": {
      "command": "node",
      "args": ["/ABS/PATH/community-bridge-mcp/dist/index.js"],
      "env": { "COMMUNITY_BRIDGE_STAFF_ID": "bridge-manager", "COMMUNITY_BRIDGE_DB": "/ABS/PATH/community-bridge-mcp/data/community-bridge.db" }
    }
  }
}
```

**The demo** (`npm run demo`) is a plain MCP client with no language model. It starts the server as the case worker, the manager, finance and another nonprofit's manager. It discovers the tools, then creates, approves and pays a $300 request, ending at **$300.00 paid, $0.00 committed, $9,700.00 available** on the $10,000 rent fund, as in the brief's example. Along the way it shows each guardrail refusing: wrong role, repeat approval, payment retry, overspend, and the other nonprofit. It checks every result (21 checks) and exits non-zero on any deviation. A recorded run is in [docs/DEMO.md](docs/DEMO.md).

### Fixture identities and seed data
| Staff id | Nonprofit | Role |
|---|---|---|
| `bridge-caseworker`, `bridge-manager`, `bridge-finance` | Community Bridge (`np-bridge`) | case worker, program manager, finance |
| `harbor-caseworker`, `harbor-manager`, `harbor-finance` | Harbor Relief Network (`np-harbor`) | the same three roles |

Funds: `fund-bridge-rent` $10,000, `fund-bridge-utilities` $2,500 and `fund-harbor-transport` $5,000. Participants: `par-bridge-001` to `003` and `par-harbor-001` to `002`.

### HTTP mode (test-only extra, outside the brief's scope)
Lets remote MCP clients try the server. It is **not** the production auth design (that's in SPEC section 9). Each identity gets a random access key, sent as `Authorization: Bearer <key>` to `POST /mcp`, or in the path (`/mcp/<key>`) for clients that can't set headers.
```bash
npm run -s keys:generate                        # prints MCP_ACCESS_KEYS JSON: {"<key>": "<staff id>", ...}
MCP_ACCESS_KEYS='<json>' PORT=3000 npm run start:http
MCP_URL=http://localhost:3000 MCP_ACCESS_KEYS='<json>' npm run live-check   # 25 end-to-end checks
```

## Tests and results
| File | Tests | Covers |
|---|---|---|
| `tests/service.test.ts` | 24 | Every business rule and failure case on a real SQLite file. Each failure case asserts the DB is unchanged |
| `tests/money.test.ts` | 3 | Exact dollar parsing and formatting |
| `tests/concurrency.test.ts` | 6 | Real OS processes released at the same instant: competing approvals, double approval, approve vs reject, double payment, duplicate create; a lock timeout returns `BUSY` |
| `tests/e2e.test.ts` | 6 | Over MCP stdio: discovery, full flow, schema errors, identity, confirmation hints on approve/reject/pay |
| `tests/http.test.ts` | 4 | HTTP mode: keys, 401s, full flow |

**Actual results** (2026-12-20):
- **Linux, Node 22.23.5:** `npm test` **42 of 42 passed** (before the confirmation-hint test was added). `npm run typecheck` is clean. `npm run demo` passes all 21 checks and matches the brief's numbers. `live-check` **25 of 25 passed** against a local HTTP server, and against the hosted test copy.
- **Windows 10, Node 22.24.0:** `npm test` **43 of 43 passed**. `typecheck` and `build` are clean, `demo` passes all 21 checks, `live-check` passes 25 of 25 against a local HTTP server, and a fresh copy (`npm ci`, `db:reset`, `test`, `demo`) passes.
- **Coverage:** **84%** of statements overall, `service.ts` 99%, `money.ts` 100% (details and caveats in [DESIGN.md](docs/DESIGN.md#validation-approach)).
- **Hosted test copy:** https://community-bridge-mcp.onrender.com (`/healthz` is open; `/mcp` needs one of the access keys set on the host). It runs on a free plan, so the first request after a quiet spell takes about 20 s while it wakes, and it reseeds its data on every restart.

`npm run bench` results and what they mean are in [docs/BENCHMARK.md](docs/BENCHMARK.md).
**Not run:** macOS.

### How competing approvals are handled (R11)
- **The lock:** approval runs in `BEGIN IMMEDIATE`, so SQLite lets only one writer in at a time across every process sharing the file.
- **The two guarded updates:** inside the transaction, the request moves only `WHERE status = 'Pending'`, and the fund's committed total rises only `WHERE allocation − committed − paid >= amount`. Otherwise the caller gets `INSUFFICIENT_FUNDS` and the transaction rolls back.
- **The backstop:** a table rule, `CHECK (committed + paid <= allocation)`.
- **Identity too:** the caller's identity and role are checked inside the same transaction, so there's no gap between the permission check and the write.
- **Under heavy load:** a writer waits up to 5 s for the lock. If it still can't get it, the call returns `BUSY` with `retryable: true`, and nothing has changed.

**How it was verified:**
- `tests/concurrency.test.ts` starts one OS process per action, waits until all are ready, then releases them together, so their transactions overlap (measured: all start within 2 to 8 ms of each other).
- 10 processes approve $400 requests on a $2,500 fund: exactly 6 succeed, and committed is $2,400. 6 processes approve one request: exactly 1 succeeds. Approve against reject on one request: one wins, and the fund matches the winner. 6 payments of one request: paid once. 6 creates with one `client_request_id`: one request.
- Mutation checks: with the `available >= amount` guard removed, the first test fails. A planted check-then-act bug (read the fund outside the lock, then write) is caught in 5 of 5 runs; the earlier version of the test, without the start barrier, caught it in only 2 of 3.
- `npm run bench` runs up to 16 processes approving at once; the fund totals matched the approved requests after every run ([docs/BENCHMARK.md](docs/BENCHMARK.md)).

## Requirement → implementation → tests
| Req | Implementation | Tests |
|---|---|---|
| R1 identity | `identity.ts` `resolveActor`; `index.ts` exits with code 2 | service "missing or unknown identity"; e2e "refuses to start", "arguments cannot change identity" |
| R2 tenancy | `service.ts`: every query filters by `nonprofit_id` | service "nonprofit isolation" (3 tests); e2e and http other-nonprofit `NOT_FOUND` |
| R3 roles | `identity.ts` `PERMISSIONS` / `authorize` | service "roles" (3 tests); e2e `FORBIDDEN` |
| R4 create | `service.createRequest` | "submitting creates a Pending request" |
| R5 approve | `service.approveRequest` | brief example; "insufficient funding" (4 tests) |
| R6 reject | `service.rejectRequest` | "rejecting a Pending request" |
| R7 pay | `service.recordPayment` | brief example; payment retry; drift guard |
| R8 transitions, no edits | `requireStatus`, `transition`, DB trigger | "disallowed transitions", "database refuses edits" |
| R9 money | `money.ts`, the `amount` schema in `server.ts`, DB integer checks | `money.test.ts`; "exact cents"; e2e amount validation |
| R10 tools | `server.ts` | e2e discovery, output schemas, advertised amount format |
| R11 concurrency | `db.inWriteTransaction`, guarded UPDATE, CHECK | `concurrency.test.ts` (6 tests); "CHECK rule blocks overspend"; `npm run bench` |
| R12 retries | `INVALID_STATE` on repeats; `client_request_id` | "retries and duplicates" (4 tests) |
| R13 storage, seed | `db.ts`, `seed.ts`, `npm run db:reset` | every test resets a temp DB; startup refuses an empty DB |
| R14 logs | `logger.ts` (stderr only) | the e2e tests run over stdio, where any stray stdout would break the protocol |
| R15 audit | `service.event` | brief example asserts the history |

## How AI was used
I used Claude (via Claude Code) for planning, implementation, testing and reviews. I made the design choices: TypeScript, stored totals, and keeping HTTP mode as a test-only extra. Claude wrote most of the code and documentation. I checked its work against tests, the brief's worked example and live runs.

What I did and checked myself:
- Checked that the build followed the spec, and ran the demo to see it work.
- Worked through the race conditions: every write is atomic, and writes run one at a time (serialised).
- Made sure a write that can't get the database lock waits a bounded time (up to 5 s), then fails with a retryable `BUSY` error, so nothing retries in a loop.
- Used Claude only where it was needed and kept the judgment calls myself, so it had no room to guess or hallucinate.
- Added Zod validation of every tool's input and output, so results always come back in a fixed structure.

1. **Requirements and spec.**
   - *Prompts:* "lets plan this assignment" (with the brief), then "can you tell me the system design we are going to follow before building one".
   - *Result:* Claude summarised the brief and flagged competing approvals as the hardest rule. It proposed two designs, stored totals with a guarded update plus a DB rule, or totals computed from requests. I chose stored totals. The plan also settled how repeats, a missing identity and the purpose field behave.
   - *Evidence:* the safety claim was later proven by the multi-process race tests, and by a mutation check showing those tests fail when the guard is removed.
2. **Implementation.**
   - *Prompt:* "Build version 1 … in TypeScript. Follow the approved design (stored totals …). Done when v1 runs and its tests pass."
   - *Result:* the server, seed/reset command, demo and 29 tests.
   - *Evidence:* the test run; the demo reproducing the brief's example exactly; a re-run from a clean unzip.
   - *Corrections:* the build session couldn't see the design file and took amounts as integer cents instead of the design's `"300.00"` strings. The later failure review showed that a model sending `300`, meaning $300, created a $3.00 request, so it was changed back, with tests (SPEC v1.2). Before running anything, Claude also caught that its approve and pay responses would report pending amounts as $0, and fixed it.
3. **Debugging and verification.**
   - *Prompts:* "got 502", "can you test them? validate them?", "first security", "list down all the possible failure scenarios".
   - *Results:*
     - The 502 was traced to the hosting plan's cold start, not the code: the host's logs showed no failures and no requests reaching the app, and a direct probe took about 19 s to wake. A 25-check live run then passed.
     - A security review and a 55-scenario failure catalogue ran probes that confirmed real gaps. Two were fixed (dollar strings, the empty-DB message); the rest are listed in DESIGN.md as limitations.
   - *Evidence:* hosting logs, probe output, test runs.
   - *Correction:* a scripted edit by Claude duplicated a command-line flag in the race test; it was caught on inspection and fixed.
4. **Race conditions and scalability.**
   - *Prompt:* "does it satisfy race conditions? and scalability issues?"
   - *Results:*
     - Claude tested its own race test first, and found it weak: a planted check-then-act bug slipped through 1 run in 3, because processes often started one after another. It added a start barrier (now 5 of 5) and three more races.
     - Reviewing every concurrent path found three smaller races, all fixed: identity checked outside the write lock, a fund summary read in two steps (an amount could show in neither committed nor pending), and a "database is locked" failure when one server started while another was shutting down (5 of 8 test runs).
     - A benchmark (`npm run bench`) measured the limits. It led to two indexes (list 71 ms to 0.3 ms at 100,000 requests) and a retryable `BUSY` error in place of `INTERNAL`.
   - *Evidence:* test runs before and after each fix; [docs/BENCHMARK.md](docs/BENCHMARK.md).
5. **Windows check and final review.**
   - *Prompts:* the failing `npm test` output, then asking Claude to fix the demo and to review every file for submission readiness.
   - *Results:*
     - The tests couldn't start because the machine had Node 20, and the project needs 22.13 or newer. With Node 22 LTS installed, everything passed on Windows: all tests, the demo, the live check and a fresh-copy run.
     - The demo reported only "Connection closed" when the database hadn't been seeded. It now shows the server's own message, which says to run `npm run db:reset`.
     - A file-by-file review found no correctness bugs. It corrected outdated statements in the docs, and approve, reject and pay were marked as needing a person's confirmation in MCP clients that support it (SPEC v1.4).
   - *Evidence:* test, demo and live-check runs on Windows 10 with Node 22.24.0.

## Time spent
> **TODO (author):** actual active time, for example planning and design _h, build and tests _h, reviews and docs _h.

## Project layout
`src/` server code (see [DESIGN.md](docs/DESIGN.md#approach)) · `scripts/` reset, demo, MCP client helper, HTTP key generator, live check, benchmark · `tests/` · `docs/` spec and design · `data/` SQLite file (created by `db:reset`, git-ignored)
