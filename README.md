# Community Bridge MCP Server

Headless MCP server (TypeScript, stdio) for emergency assistance funding: case workers submit requests,
program managers approve/reject, finance records simulated payments, everyone reads funding summaries.
Spec: [docs/SPEC.md](docs/SPEC.md).

## Setup and commands
Requires Node.js **22.13+** (uses the built-in `node:sqlite`; tested on 22.23.5). Dependencies are pinned exactly in `package.json` and `package-lock.json`.

```bash
npm ci                 # install pinned dependencies
npm run db:reset       # create/reset data/community-bridge.db and load seed data (separate from startup)
npm run demo           # MCP client demo: discover tools, create -> approve -> pay -> funding summary
npm test               # 33 tests: service, multi-process concurrency, end-to-end over MCP stdio
npm run typecheck
COMMUNITY_BRIDGE_STAFF_ID=bridge-manager npm start   # run the stdio server as one identity
```

Environment: `COMMUNITY_BRIDGE_STAFF_ID` (required, fixture identity), `COMMUNITY_BRIDGE_DB` (default `data/community-bridge.db`), `LOG_DEBUG=1`.

### Fixture identities
| Staff id | Nonprofit | Role |
|---|---|---|
| `bridge-caseworker` / `bridge-manager` / `bridge-finance` | Community Bridge (`np-bridge`) | case_worker / program_manager / finance |
| `harbor-caseworker` / `harbor-manager` / `harbor-finance` | Harbor Relief Network (`np-harbor`) | same |

Funds: `fund-bridge-rent` $10,000, `fund-bridge-utilities` $2,500, `fund-harbor-transport` $5,000. Participants: `par-bridge-001..003`, `par-harbor-001..002`.

### MCP client config (e.g. Claude Desktop)
```json
{
  "mcpServers": {
    "community-bridge-manager": {
      "command": "node",
      "args": ["--disable-warning=ExperimentalWarning", "--import", "tsx", "/ABS/PATH/bonterra-mcp/src/index.ts"],
      "cwd": "/ABS/PATH/bonterra-mcp",
      "env": { "COMMUNITY_BRIDGE_STAFF_ID": "bridge-manager", "COMMUNITY_BRIDGE_DB": "/ABS/PATH/bonterra-mcp/data/community-bridge.db" }
    }
  }
}
```
Add one entry per identity you want to act as.

### HTTP mode (online testing only)
Hosting is out of scope for the assignment; this mode exists so the server can be tried from remote MCP clients.
```bash
npm run -s keys:generate            # prints an MCP_ACCESS_KEYS JSON value: {"<secret key>": "<staff id>", ...}
MCP_ACCESS_KEYS='<that JSON>' PORT=3000 npm run start:http
```
Endpoint: `POST /mcp` with `Authorization: Bearer <key>`, or `POST /mcp/<key>` for clients that cannot set headers (e.g. claude.ai custom connectors). `GET /healthz` is open. Stateless Streamable HTTP with JSON responses. The key maps to a staff id on the server, standing in for OAuth (SPEC section 7). Keys in a URL can end up in logs, so treat them as test-only.

## Layout
- `src/db.ts` schema, DB rules (CHECK, immutability trigger), `BEGIN IMMEDIATE` helper
- `src/identity.ts` identity resolution + role matrix
- `src/service.ts` business rules (transitions, budget math, tenancy)
- `src/server.ts` MCP tool definitions (input/output schemas, error mapping)
- `src/index.ts` stdio entry; `src/http.ts` HTTP entry (online testing); `src/logger.ts` stderr JSON logs
- `scripts/reset-db.ts`, `scripts/demo.ts`, `scripts/mcp-client.ts`
- `tests/service.test.ts`, `tests/concurrency.test.ts`, `tests/e2e.test.ts`

## How competing approvals are handled (R11)
Approval runs in `BEGIN IMMEDIATE`, so SQLite grants one writer at a time across all processes sharing the file. Inside it, the request moves only `WHERE status = 'Pending'` and the fund's committed total rises only `WHERE allocation − committed − paid >= amount`; otherwise `INSUFFICIENT_FUNDS` and rollback. A table `CHECK (committed + paid <= allocation)` backs this up.
**Verification:** `tests/concurrency.test.ts` spawns 10 separate OS processes approving $400 requests against a $2,500 fund at once; exactly 6 succeed and committed = $2,400. A second test races 6 processes on the same request; exactly 1 succeeds. As a mutation check, removing the `available >= amount` guard makes the first test fail (the CHECK constraint then raises a raw DB error instead of `INSUFFICIENT_FUNDS`).

## Requirement → implementation → tests
| Req | Implementation | Tests |
|---|---|---|
| R1 identity | `identity.ts resolveActor`, `index.ts` exit(2) | service "missing or unknown identity"; e2e "refuses to start", "arguments cannot change identity" |
| R2 tenancy | `service.ts loadRequest/requireOwned/fundSummaries` (all `nonprofit_id = ?`) | service "nonprofit isolation" ×3; e2e harbor NOT_FOUND |
| R3 roles | `identity.ts PERMISSIONS/authorize` | service "roles" ×3; e2e FORBIDDEN |
| R4 create | `service.createRequest` | "submitting creates a Pending request" |
| R5 approve | `service.approveRequest` | brief example; "insufficient funding" ×4 |
| R6 reject | `service.rejectRequest` | "rejecting a Pending request" |
| R7 pay | `service.recordPayment` | brief example; payment retry |
| R8 transitions/immutability | `requireStatus`, `transition`, DB trigger | "disallowed transitions", "database refuses edits" |
| R9 money | `money.ts`, zod `int().positive()`, DB `typeof = integer` | "exact cents", "invalid amounts", e2e schema validation |
| R10 tools | `server.ts` | e2e tool discovery + output schemas |
| R11 concurrency | `db.inWriteTransaction`, guarded UPDATE, CHECK | `concurrency.test.ts` ×2, "CHECK rule blocks overspend" |
| R12 retries | INVALID_STATE on repeat; `client_request_id` | "retries and duplicates" ×4 |
| R13 storage/seed | `db.ts`, `seed.ts`, `npm run db:reset` | all tests use `resetDatabase` on a temp file |
| R14 logs | `logger.ts` (stderr only) | e2e passes over stdio (any stdout noise would break the protocol) |
| R15 audit | `service.event` | brief example asserts history |

## Test results (actual)
`npm test` on Node 22.23.5: **4 files, 33 tests, all passed** (includes `tests/http.test.ts`) (~4 s). `npm run typecheck`: clean. `npm run demo`: completes with the brief's numbers (paid $300.00, committed $0.00, available $9,700.00 on the rent fund).
Not run: no load/soak testing; not tested on Windows/macOS.

## Known limitations / next priorities
- SQLite single-file storage serializes all writes; fine for this scale, Postgres with row locks for production.
- `node:sqlite` is still flagged experimental in Node 22 (warning is suppressed and goes to stderr anyway).
- No pagination cursor on `list_requests` (limit only); no cancel/refund flows (out of scope).
- Identity is fixed per server process (stdio); HTTP + OAuth design is in SPEC §7, not implemented.

## AI-assisted workflow
_To be completed by the author: three examples (spec, implementation, debugging/verification) with prompt excerpts, the suggestion, and the evidence used to check it._

## Time spent
_To be completed by the author._
