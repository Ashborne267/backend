import path from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { Store, type MigrationEvent } from "./store.js";

/** Run pending schema migrations and emit each progress step as a structured event. */
export async function runMigrations(
  pool: Pool,
  onEvent: (event: MigrationEvent) => void = (event) =>
    console.log(JSON.stringify(event)),
): Promise<MigrationEvent[]> {
  return new Store(pool, Buffer.alloc(32)).migrate({ onEvent });
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    await runMigrations(pool);
  } catch (error) {
    process.exitCode = 1;
    throw error;
  } finally {
    await pool.end();
  }
}
