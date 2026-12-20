// Print a fresh MCP_ACCESS_KEYS value (one random key per fixture identity) for the HTTP mode.
import { randomBytes } from "node:crypto";
import { SEED } from "../src/seed.js";

const keys: Record<string, string> = {};
for (const s of SEED.staff) keys[randomBytes(24).toString("base64url")] = s.id;
console.log(JSON.stringify(keys));
