import pg from "pg";

// pg returns BIGINT as a string by default; parse it so amounts stay exact.
pg.types.setTypeParser(20, (value) => BigInt(value));

const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error("DATABASE_URL is not set");

export const pool = new pg.Pool({ connectionString });

export type Db = pg.Pool | pg.PoolClient;

// Every query in `work` runs on the same connection, so the rollback covers all of them.
export async function withTransaction<T>(
  work: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}
