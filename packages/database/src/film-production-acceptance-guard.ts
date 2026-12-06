/** Dedicated disposable PostgreSQL only. No DATABASE_URL fallback, no remote hosts, no implicit writes. */
export function filmAcceptanceTarget(env: Record<string, string | undefined>): { url: string; name: string } {
  const name = env.FILM_ACCEPTANCE_DATABASE_NAME, url = env.FILM_ACCEPTANCE_DATABASE_URL;
  if (env.FILM_ACCEPTANCE_AUTHORIZED !== "true" || !name || !/^ads_film_acceptance_[a-z0-9_]{6,40}$/.test(name) || !url) {
    throw new Error("Film acceptance requires explicit authorization and a new named ads_film_acceptance_ database.");
  }
  let parsed: URL;
  try { parsed = new URL(url); } catch { throw new Error("Film acceptance database URL is invalid."); }
  if (!["postgres:", "postgresql:"].includes(parsed.protocol) || !["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)
    || decodeURIComponent(parsed.pathname) !== `/${name}` || parsed.search || parsed.hash) {
    throw new Error("Film acceptance must use the exact named disposable database on loopback without URL overrides.");
  }
  if (env.DATABASE_URL) {
    let existing: URL | null = null;
    try { existing = new URL(env.DATABASE_URL); } catch { /* It is never used. */ }
    if (env.DATABASE_URL === url || (existing && decodeURIComponent(existing.pathname) === `/${name}`)) {
      throw new Error("Film acceptance cannot reuse DATABASE_URL or its database name.");
    }
  }
  return { url, name };
}
export async function verifyEmptyFilmAcceptanceDatabase(pool: {
  query(sql: string): Promise<{ rows: Array<Record<string, unknown>> }>;
}, name: string): Promise<void> {
  const identity = await pool.query("SELECT current_database() AS name");
  if (identity.rows[0]?.name !== name) throw new Error("Film acceptance connected to the wrong database.");
  const existing = await pool.query(`SELECT count(*)::int AS total FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%'`);
  if (existing.rows[0]?.total !== 0) throw new Error("Film acceptance requires an empty database. It never drops existing data.");
}
