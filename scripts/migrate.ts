// Applies the .sql files in migrations/ that haven't run yet, in filename order.
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { pool } from "../src/db";

const migrationsDir = path.resolve(import.meta.dirname, "..", "migrations");

const client = await pool.connect();
try {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename   TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  const applied = await client.query<{ filename: string }>("SELECT filename FROM schema_migrations");
  const done = new Set(applied.rows.map((row) => row.filename));
  const files = (await readdir(migrationsDir)).filter((f) => f.endsWith(".sql")).sort();

  let ran = 0;
  for (const file of files.filter((f) => !done.has(f))) {
    const sql = await readFile(path.join(migrationsDir, file), "utf8");
    // A file and its record commit together, so a failed file leaves no trace.
    try {
      await client.query("BEGIN");
      await client.query(sql);
      await client.query("INSERT INTO schema_migrations (filename) VALUES ($1)", [file]);
      await client.query("COMMIT");
      console.log(`applied  ${file}`);
      ran++;
    } catch (err) {
      await client.query("ROLLBACK");
      console.error(`FAILED   ${file}`);
      throw err;
    }
  }
  console.log(ran === 0 ? "Database is up to date." : `${ran} migration(s) applied.`);
} finally {
  client.release();
  await pool.end();
}
