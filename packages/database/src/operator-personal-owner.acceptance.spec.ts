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

  it("keeps a second concurrent personal anchor insert from failing", async () => {
    const ownerId = staffPersonalOwnerId("race-admin");
    const first = await pool.connect();
    const second = await pool.connect();
    try {
      const secondPid = Number((await second.query("SELECT pg_backend_pid() AS pid")).rows[0].pid);
      await first.query("BEGIN");
      await ensureOperatorPersonalAccount(first, workspaceId, ownerId);
      const pending = ensureOperatorPersonalAccount(second, workspaceId, ownerId);
      const deadline = Date.now() + 5000;
      let waiting = false;
      while (Date.now() < deadline) {
        const lock = await root.query(
          "SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND wait_event = 'transactionid'",
          [secondPid],
        );
        if ((lock.rowCount ?? 0) > 0) {
          waiting = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(waiting).toBe(true);
      await first.query("COMMIT");
      await pending;
    } finally {
      await first.query("ROLLBACK").catch(() => undefined);
      await second.query("ROLLBACK").catch(() => undefined);
      first.release();
      second.release();
    }
    const rows = await pool.query("SELECT ownership_kind FROM creator_account WHERE id = $1", [ownerId]);
    expect(rows.rows).toEqual([{ ownership_kind: "staff_personal" }]);
    expect(String((await pool.query("SELECT owner_account_id FROM project WHERE id = $1", [legacyProject])).rows[0].owner_account_id)).toBe(PERSONAL);
  });

  it("reads generated scene dialogue and skips archived shots", async () => {
    const hash = "b".repeat(64);
    const storyId = String((await pool.query(
      "SELECT id FROM story_revision WHERE project_id = $1",
      [legacyProject],
    )).rows[0].id);
    const episodeId = String((await pool.query(
      "INSERT INTO episode (workspace_id, project_id, episode_no, title) VALUES ($1, $2, 1, '门口') RETURNING id",
      [workspaceId, legacyProject],
    )).rows[0].id);
    const output = {
      title: "门口",
      scenes: [{
        sceneNo: 1,
        action: "推开门",
        dialogue: [{ characterId: "C1", line: "你改了记录", delivery: "低声" }],
        shots: [{ shotNo: 1, description: "门缝里的灯" }],
      }],
      handoffFacts: ["店员发现记录被改"],
      apiKey: "sk-live-secret",
    };
    const runId = randomUUID();
    await pool.query(
      `INSERT INTO auto_creation_run
        (id, workspace_id, project_id, actor_id, idempotency_key, input_hash, input_json, provider_key, model, state, call_cap, created_at, updated_at)
       VALUES ($1, $2, $3, 'server', 'owner-reading', $4, '{}'::jsonb, 'deepseek', 'fixture', 'completed', 1, now(), now())`,
      [runId, workspaceId, legacyProject, hash],
    );
    await pool.query(
      `INSERT INTO auto_creation_stage
        (run_id, workspace_id, stage_key, ordinal, state, output_json, output_hash, script_save, updated_at)
       VALUES ($1, $2, 'episode:1', 1, 'completed', $3::jsonb, $4, 'pending', now())`,
      [runId, workspaceId, JSON.stringify(output), hash],
    );
    const scriptId = String((await pool.query(
      `INSERT INTO script_revision
        (workspace_id, project_id, episode_id, revision_no, source_story_revision_id, content_json, content_hash, created_by)
       VALUES ($1, $2, $3, 1, $4, '{"text":"草稿不会盖住生成结果"}'::jsonb, $5, 'fixture') RETURNING id`,
      [workspaceId, legacyProject, episodeId, storyId, hash],
    )).rows[0].id);
    const activeScene = String((await pool.query(
      "INSERT INTO scene (workspace_id, project_id, episode_id) VALUES ($1, $2, $3) RETURNING id",
      [workspaceId, legacyProject, episodeId],
    )).rows[0].id);
    const activeSceneRevision = String((await pool.query(
      `INSERT INTO scene_revision
        (workspace_id, project_id, episode_id, scene_id, revision_no, source_script_revision_id, ordinal, heading, summary, content_hash, created_by)
       VALUES ($1, $2, $3, $4, 1, $5, 1, '门口', '现行场次', $6, 'fixture') RETURNING id`,
      [workspaceId, legacyProject, episodeId, activeScene, scriptId, hash],
    )).rows[0].id);
    await pool.query("UPDATE scene SET current_revision_id = $2 WHERE id = $1", [activeScene, activeSceneRevision]);
    const activeShot = String((await pool.query(
      "INSERT INTO shot (workspace_id, project_id, episode_id, scene_id) VALUES ($1, $2, $3, $4) RETURNING id",
      [workspaceId, legacyProject, episodeId, activeScene],
    )).rows[0].id);
    await pool.query(
      `INSERT INTO shot_revision
        (workspace_id, project_id, scene_id, shot_id, revision_no, source_scene_revision_id, ordinal, shot_type, camera, action, prompt_text, content_hash, created_by)
       VALUES ($1, $2, $3, $4, 1, $5, 1, '中景', '固定', '门口站着', '灯', $6, 'fixture')`,
      [workspaceId, legacyProject, activeScene, activeShot, activeSceneRevision, hash],
    );
    const archivedShot = String((await pool.query(
      "INSERT INTO shot (workspace_id, project_id, episode_id, scene_id, archived_at) VALUES ($1, $2, $3, $4, now()) RETURNING id",
      [workspaceId, legacyProject, episodeId, activeScene],
    )).rows[0].id);
    await pool.query(
      `INSERT INTO shot_revision
        (workspace_id, project_id, scene_id, shot_id, revision_no, source_scene_revision_id, ordinal, shot_type, camera, action, prompt_text, content_hash, created_by)
       VALUES ($1, $2, $3, $4, 1, $5, 2, '远景', '固定', '已删除的镜头', '旧', $6, 'fixture')`,
      [workspaceId, legacyProject, activeScene, archivedShot, activeSceneRevision, hash],
    );
    const archivedScene = String((await pool.query(
      "INSERT INTO scene (workspace_id, project_id, episode_id, archived_at) VALUES ($1, $2, $3, now()) RETURNING id",
      [workspaceId, legacyProject, episodeId],
    )).rows[0].id);
    const archivedSceneRevision = String((await pool.query(
      `INSERT INTO scene_revision
        (workspace_id, project_id, episode_id, scene_id, revision_no, source_script_revision_id, ordinal, heading, summary, content_hash, created_by)
       VALUES ($1, $2, $3, $4, 1, $5, 2, '旧场', '已替换', $6, 'fixture') RETURNING id`,
      [workspaceId, legacyProject, episodeId, archivedScene, scriptId, hash],
    )).rows[0].id);
    const replacedShot = String((await pool.query(
      "INSERT INTO shot (workspace_id, project_id, episode_id, scene_id) VALUES ($1, $2, $3, $4) RETURNING id",
      [workspaceId, legacyProject, episodeId, archivedScene],
    )).rows[0].id);
    await pool.query(
      `INSERT INTO shot_revision
        (workspace_id, project_id, scene_id, shot_id, revision_no, source_scene_revision_id, ordinal, shot_type, camera, action, prompt_text, content_hash, created_by)
       VALUES ($1, $2, $3, $4, 1, $5, 1, '近景', '固定', '已替换的场次', '旧', $6, 'fixture')`,
      [workspaceId, legacyProject, archivedScene, replacedShot, archivedSceneRevision, hash],
    );
    const reading = await new AdminOpsStore(pool).getWorkReading(workspaceId, legacyProject);
    const episode = reading.episodes.find((item) => item.no === 1);
    expect(episode?.source).toBe("generated");
    expect(episode?.text).toContain("推开门");
    expect(episode?.text).toContain("你改了记录");
    expect(episode?.text).toContain("门缝里的灯");
    expect(episode?.text).not.toContain("sk-live-secret");
    expect(reading.shots.map((shot) => shot.description)).toEqual(["门口站着"]);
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
