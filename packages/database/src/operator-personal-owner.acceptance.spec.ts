import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AdminOpsStore } from "./admin-ops-store";
import { CreatorAccountStore } from "./creator-account-store";
import { runWithStoreCreatorAccess } from "./creator-access-context";
import { runMigrations } from "./migrations";
import { ensureOperatorPersonalAccount } from "./runtime-store";
import { BOOTSTRAP_OPERATOR_OWNER_ID, LEGACY_OWNER_ACCOUNT_ID, operatorPersonalUsername, staffPersonalOwnerId } from "@ai-drama/domain";

const databaseUrl = process.env.OPERATOR_OWNER_ACCEPTANCE_DATABASE_URL;
if (!databaseUrl) throw new Error("OPERATOR_OWNER_ACCEPTANCE_DATABASE_URL is required; DATABASE_URL is never used");
const databaseName = new URL(databaseUrl).pathname.replace(/^\//, "");
if (!/^drama_migrate_test$/.test(databaseName) || process.env.DATABASE_URL === databaseUrl) {
  throw new Error("Refusing to migrate a database that is not the isolated drama_migrate_test");
}

const schema = `owner_${randomUUID().replaceAll("-", "")}`;
const root = new Pool({ connectionString: databaseUrl });
const pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema},public`, max: 4 });
const MIGRATION = "20261213000100_operator_personal_owner";
const STAFF = "11111111-1111-4111-8111-111111111111";
const PERSONAL = staffPersonalOwnerId(STAFF);

describe("operator personal owner migration", () => {
  let workspaceId = "";
  let legacyProject = "";
  let creatorProject = "";
  let creatorId = "";
  let beforeLegacy = "";

  beforeAll(async () => {
    await root.query("CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public");
    await root.query(`CREATE SCHEMA "${schema}"`);
    await root.query(`CREATE FUNCTION "${schema}".digest(text, text) RETURNS bytea LANGUAGE SQL IMMUTABLE AS 'SELECT public.digest($1, $2)'`);
    await runMigrations(pool, undefined, { before: MIGRATION });
    workspaceId = String((await pool.query("INSERT INTO workspace(name) VALUES ('归属验收') RETURNING id")).rows[0].id);
    legacyProject = String((await pool.query(
      "INSERT INTO project(workspace_id, title, premise) VALUES ($1, '历史钥匙', '旧正文') RETURNING id",
      [workspaceId],
    )).rows[0].id);
    creatorId = String((await pool.query(
      `INSERT INTO creator_account(id, workspace_id, username, password_hash, status)
       VALUES (gen_random_uuid(), $1, 'linxia', 'synthetic', 'ACTIVE') RETURNING id`,
      [workspaceId],
    )).rows[0].id);
    creatorProject = String((await pool.query(
      "INSERT INTO project(workspace_id, title, premise, owner_account_id) VALUES ($1, '林夏的作品', '新正文', $2) RETURNING id",
      [workspaceId, creatorId],
    )).rows[0].id);
    const role = String((await pool.query(
      "INSERT INTO staff_role(id, workspace_id, code, name) VALUES (gen_random_uuid(), $1, 'operator', '运营') RETURNING id",
      [workspaceId],
    )).rows[0].id);
    await pool.query(
      `INSERT INTO staff_account(id, workspace_id, username, display_name, status, role_id, auth_source)
       VALUES ($1, $2, 'admin-a', '管理员甲', 'active', $3, 'invite')`,
      [STAFF, workspaceId, role],
    );
    await pool.query(
      `INSERT INTO story_revision(workspace_id, project_id, revision_no, content_json, content_hash, created_by)
       VALUES ($1, $2, 1, $3::jsonb, $4, 'fixture')`,
      [workspaceId, legacyProject, JSON.stringify({ text: "可见的故事正文", apiKey: "sk-live-secret", token: "hidden" }), "a".repeat(64)],
    );
    beforeLegacy = JSON.stringify((await pool.query(
      "SELECT id, title, premise, owner_account_id, version FROM project WHERE id = $1",
      [legacyProject],
    )).rows[0]);
  });

  afterAll(async () => {
    await pool.end();
    try { await root.query(`DROP SCHEMA "${schema}" CASCADE`); } finally { await root.end(); }
  });

  it("keeps historical project rows and marks only the legacy account", async () => {
    const applied = await runMigrations(pool);
    expect(applied.applied).toContain(MIGRATION);
    const legacy = await pool.query("SELECT id, title, premise, owner_account_id, version FROM project WHERE id = $1", [legacyProject]);
    expect(JSON.stringify(legacy.rows[0])).toBe(beforeLegacy);
    expect(String(legacy.rows[0].owner_account_id)).toBe(LEGACY_OWNER_ACCOUNT_ID);
    const kinds = await pool.query("SELECT username, ownership_kind, staff_id FROM creator_account ORDER BY username");
    expect(kinds.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ username: "legacy-owner", ownership_kind: "legacy", staff_id: null }),
      expect.objectContaining({ username: "linxia", ownership_kind: "creator", staff_id: null }),
    ]));
    const again = await runMigrations(pool);
    expect(again.applied).not.toContain(MIGRATION);
    expect(String((await pool.query("SELECT owner_account_id FROM project WHERE id = $1", [creatorProject])).rows[0].owner_account_id)).toBe(creatorId);
  });

  it("creates a personal anchor that cannot log in and does not claim the historical work", async () => {
    const client = await pool.connect();
    try {
      await runWithStoreCreatorAccess({ kind: "scoped", ownerAccountId: PERSONAL, actorId: "server-owner", staffId: STAFF }, () =>
        ensureOperatorPersonalAccount(client, workspaceId, PERSONAL));
      await ensureOperatorPersonalAccount(client, workspaceId, BOOTSTRAP_OPERATOR_OWNER_ID);
    } finally {
      client.release();
    }
    const personal = await pool.query(
      "SELECT ownership_kind, status, staff_id, username FROM creator_account WHERE id = $1",
      [PERSONAL],
    );
    expect(personal.rows[0]).toMatchObject({ ownership_kind: "staff_personal", status: "ACTIVE", staff_id: STAFF, username: operatorPersonalUsername(PERSONAL) });
    const bootstrap = await pool.query("SELECT ownership_kind, staff_id FROM creator_account WHERE id = $1", [BOOTSTRAP_OPERATOR_OWNER_ID]);
    expect(bootstrap.rows[0]).toMatchObject({ ownership_kind: "bootstrap_operator", staff_id: null });
    const accounts = new CreatorAccountStore(pool);
    expect(await accounts.findActiveByUsername(workspaceId, operatorPersonalUsername(PERSONAL))).toBeNull();
    const managed = await accounts.listManaged(workspaceId);
    expect(managed.map((account) => account.username)).toEqual(["linxia"]);
    expect(String((await pool.query("SELECT owner_account_id FROM project WHERE id = $1", [legacyProject])).rows[0].owner_account_id)).toBe(LEGACY_OWNER_ACCOUNT_ID);
  });

  it("assigns one confirmed legacy work and refuses every other row", async () => {
    const admin = new AdminOpsStore(pool);
    expect(await admin.assignLegacyOwner(workspaceId, creatorProject, PERSONAL, PERSONAL)).toBe(false);
    expect(await admin.assignLegacyOwner(workspaceId, legacyProject, LEGACY_OWNER_ACCOUNT_ID, PERSONAL)).toBe(false);
    expect(await admin.assignLegacyOwner(workspaceId, legacyProject, PERSONAL, PERSONAL)).toBe(true);
    expect(await admin.assignLegacyOwner(workspaceId, legacyProject, PERSONAL, PERSONAL)).toBe(false);
    expect(String((await pool.query("SELECT owner_account_id FROM project WHERE id = $1", [creatorProject])).rows[0].owner_account_id)).toBe(creatorId);
    expect(String((await pool.query("SELECT owner_account_id FROM project WHERE id = $1", [legacyProject])).rows[0].owner_account_id)).toBe(PERSONAL);
    const reading = await admin.getWorkReading(workspaceId, legacyProject);
    expect(reading.story?.text).toContain("可见的故事正文");
    expect(reading.story?.text).not.toContain("sk-live-secret");
    expect(reading.story?.text).not.toContain("hidden");
  });

  it("can drop the new columns without touching project rows, then keep them", async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const before = await client.query("SELECT id, title, owner_account_id, version FROM project ORDER BY title");
      await client.query("ALTER TABLE creator_account DROP CONSTRAINT creator_account_staff_id_fkey");
      await client.query("DROP INDEX creator_account_staff_id_uidx");
      await client.query("ALTER TABLE creator_account DROP COLUMN staff_id");
      await client.query("ALTER TABLE creator_account DROP CONSTRAINT creator_account_ownership_kind_check");
      await client.query("ALTER TABLE creator_account DROP COLUMN ownership_kind");
      const after = await client.query("SELECT id, title, owner_account_id, version FROM project ORDER BY title");
      expect(after.rows).toEqual(before.rows);
      await expect(ensureOperatorPersonalAccount(client, workspaceId, PERSONAL)).rejects.toMatchObject({ code: "OWNER_ACCOUNT_UNAVAILABLE" });
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
    const column = await pool.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'creator_account' AND column_name = 'ownership_kind'`,
    );
    expect(column.rows).toHaveLength(1);
    expect(String((await pool.query("SELECT owner_account_id FROM project WHERE id = $1", [creatorProject])).rows[0].owner_account_id)).toBe(creatorId);
  });
});
