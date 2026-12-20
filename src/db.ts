import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

export type Db = DatabaseSync;

export function defaultDbPath(): string {
  return resolve(process.env.COMMUNITY_BRIDGE_DB ?? "data/community-bridge.db");
}

// Schema. Database rules back up the application checks (defense in depth):
// - fund totals can never exceed the allocation (R5, R11)
// - money is integer cents and positive (R9)
// - request financial fields are immutable after submission (R8)
const SCHEMA = `
CREATE TABLE IF NOT EXISTS nonprofits (
  id   TEXT PRIMARY KEY,
  name TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS staff (
  id           TEXT PRIMARY KEY,
  nonprofit_id TEXT NOT NULL REFERENCES nonprofits(id),
  name         TEXT NOT NULL,
  role         TEXT NOT NULL CHECK (role IN ('case_worker','program_manager','finance'))
);

CREATE TABLE IF NOT EXISTS participants (
  id           TEXT PRIMARY KEY,
  nonprofit_id TEXT NOT NULL REFERENCES nonprofits(id),
  name         TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS funds (
  id               TEXT PRIMARY KEY,
  nonprofit_id     TEXT NOT NULL REFERENCES nonprofits(id),
  name             TEXT NOT NULL,
  allocation_cents INTEGER NOT NULL CHECK (typeof(allocation_cents) = 'integer' AND allocation_cents > 0),
  committed_cents  INTEGER NOT NULL DEFAULT 0 CHECK (typeof(committed_cents) = 'integer' AND committed_cents >= 0),
  paid_cents       INTEGER NOT NULL DEFAULT 0 CHECK (typeof(paid_cents) = 'integer' AND paid_cents >= 0),
  CHECK (committed_cents + paid_cents <= allocation_cents)
);

CREATE TABLE IF NOT EXISTS assistance_requests (
  id                TEXT PRIMARY KEY,
  nonprofit_id      TEXT NOT NULL REFERENCES nonprofits(id),
  participant_id    TEXT NOT NULL REFERENCES participants(id),
  fund_id           TEXT NOT NULL REFERENCES funds(id),
  purpose           TEXT NOT NULL CHECK (purpose IN ('rent','utilities','transportation','other')),
  description       TEXT NOT NULL,
  amount_cents      INTEGER NOT NULL CHECK (typeof(amount_cents) = 'integer' AND amount_cents > 0),
  status            TEXT NOT NULL CHECK (status IN ('Pending','Approved','Rejected','Paid')),
  client_request_id TEXT,
  created_by        TEXT NOT NULL REFERENCES staff(id),
  created_at        TEXT NOT NULL,
  decided_by        TEXT REFERENCES staff(id),
  decided_at        TEXT,
  decision_note     TEXT,
  paid_by           TEXT REFERENCES staff(id),
  paid_at           TEXT,
  payment_reference TEXT,
  UNIQUE (nonprofit_id, client_request_id)
);
CREATE INDEX IF NOT EXISTS idx_requests_np_status ON assistance_requests(nonprofit_id, status);

CREATE TABLE IF NOT EXISTS request_events (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id   TEXT NOT NULL REFERENCES assistance_requests(id),
  nonprofit_id TEXT NOT NULL,
  from_status  TEXT,
  to_status    TEXT NOT NULL,
  actor_id     TEXT NOT NULL REFERENCES staff(id),
  at           TEXT NOT NULL,
  note         TEXT
);

CREATE TRIGGER IF NOT EXISTS requests_immutable
BEFORE UPDATE OF nonprofit_id, participant_id, fund_id, purpose, description, amount_cents, created_by, created_at, client_request_id
ON assistance_requests
BEGIN
  SELECT RAISE(ABORT, 'assistance request fields are immutable after submission');
END;
`;

export function openDb(path: string = defaultDbPath()): Db {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(SCHEMA);
  return db;
}

/**
 * Run fn inside BEGIN IMMEDIATE ... COMMIT. IMMEDIATE takes the write lock up front,
 * so two processes approving against the same fund are serialized by SQLite (R11).
 * Any thrown error rolls back, leaving business state unchanged.
 */
export function inWriteTransaction<T>(db: Db, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}
