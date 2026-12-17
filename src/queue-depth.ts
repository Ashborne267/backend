/** Operator diagnostic: print queue counts by lifecycle state as JSON. */
import { Pool } from "pg";
import { Store } from "./store.js";

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
try {
  // No payload is decrypted, so a placeholder key is enough.
  const store = new Store(pool, Buffer.alloc(32));
  console.log(JSON.stringify(await store.queueDepth()));
} finally {
  await pool.end();
}
