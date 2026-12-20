// Separate setup/reset command (R13): `npm run db:reset`. Never run by normal startup.
import { defaultDbPath } from "../src/db.js";
import { resetDatabase } from "../src/seed.js";

const path = defaultDbPath();
resetDatabase(path);
console.error(`Database reset and seeded at ${path}`);
