import { AsyncLocalStorage } from "node:async_hooks";
import type { PoolClient } from "pg";
import { PersistenceError, type DatabasePool } from "./job-service";

interface FilmTransaction {
  pool: DatabasePool; client: PoolClient; active: boolean; workspaceId?: string;
  failed: boolean; failure?: unknown;
}
const transactions = new AsyncLocalStorage<FilmTransaction>();

/** Internal film stores only. Nested stores share one connection and one commit; no client enters an HTTP contract. */
export async function withFilmTransaction<T>(pool: DatabasePool, work: (client: PoolClient) => Promise<T>,
  options: { publicationWorkspaceId?: string } = {}): Promise<T> {
  const current = transactions.getStore();
  if (current) {
    try {
      if (!current.active) throw new PersistenceError("FILM_TRANSACTION_CLOSED", "创作事务已经结束。");
      if (current.pool !== pool) throw new PersistenceError("FILM_TRANSACTION_POOL_MISMATCH", "创作事务不能跨数据库连接池。");
      if (options.publicationWorkspaceId && current.workspaceId !== options.publicationWorkspaceId) {
        throw new PersistenceError("FILM_TRANSACTION_SCOPE", "视频发布必须从所属工作区事务开始。");
      }
      if (current.failed) throw current.failure;
      return await work(current.client);
    } catch (error) { current.failed = true; current.failure ??= error; throw error; }
  }
  const client = await pool.connect();
  const transaction: FilmTransaction = { pool, client, active: true, workspaceId: options.publicationWorkspaceId, failed: false };
  try {
    await client.query("BEGIN");
    return await transactions.run(transaction, async () => {
      // Publication must acquire this before upload/project reads, avoiding project share-lock upgrades behind this lock.
      if (transaction.workspaceId) await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`film-production:${transaction.workspaceId}`]);
      const result = await work(client);
      if (transaction.failed) throw transaction.failure;
      transaction.active = false;
      await client.query("COMMIT"); return result;
    });
  } catch (error) { transaction.active = false; await client.query("ROLLBACK").catch(() => undefined); throw error; }
  finally { transaction.active = false; client.release(); }
}
