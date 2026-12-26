import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

export interface MigrationClient {
  query(sql: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  release(): void;
}

export interface MigrationPool {
  connect(): Promise<MigrationClient>;
}

export interface MigrationResult {
  applied: string[];
  alreadyApplied: string[];
  /** Guarded single-migration runs only: migrations found in the directory and left unapplied on purpose. */
  leftPending?: string[];
}

interface MigrationFile {
  name: string;
  path: string;
}

const MIGRATION_LOCK_ID = 1_943_726_321;

function defaultMigrationDirectory(): string {
  return join(__dirname, "..", "prisma", "migrations");
}

async function discoverMigrations(directory: string): Promise<MigrationFile[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const migrations: MigrationFile[] = [];

  for (const entry of entries) {
    if (entry.isDirectory() && /^\d+_[a-z0-9_-]+$/.test(entry.name)) {
      migrations.push({ name: entry.name, path: join(directory, entry.name, "migration.sql") });
      continue;
    }

    if (entry.isFile() && /^\d+_[a-z0-9_-]+\.sql$/.test(entry.name)) {
      migrations.push({ name: entry.name, path: join(directory, entry.name) });
    }
  }

  return migrations.sort((left, right) => left.name.localeCompare(right.name));
}

export interface MigrationOptions {
  /**
   * Apply only the migrations whose names sort before this one. Used by isolated acceptances to build the schema of an
   * earlier release and then upgrade it with a second, unrestricted run. The deploy command never sets it.
   */
  before?: string;
  /**
   * Apply exactly this one migration and nothing else, for a release that must not take other pending migrations
   * along (the default run applies every pending one). Same lock, transaction, checksum and ledger as a normal run.
   * Refused, before anything is applied, unless every migration in `requires` is recorded with its file's checksum
   * and every recorded migration still matches its file. Already recorded with the same checksum: nothing happens.
   */
  only?: { name: string; requires: readonly string[] };
}

/** The seven migrations every business database already has (through 20261011000100_episode_plan). */
export const BASE_MIGRATIONS = [
  "20260924000100_m1b_job_core",
  "20260925000100_m2a_text_chain",
  "20260928000100_script_dependency_scopes",
  "20260928000200_m3a_media_assets",
  "20260928000300_m3b_job_shot_lineage",
  "20261008000100_title_writing",
  "20261011000100_episode_plan",
] as const;

/**
 * Lets title_writing_run and title_writing_call store provider_key 'anthropic' (Claude). Independent of the script
 * breakdown migration: it can be applied alone on a database with the base migrations, with or without that one.
 */
export const WRITING_PROVIDER_MIGRATION = "20261016000100_writing_provider_anthropic";

/**
 * Creates writing_candidate_request, the online candidates of the workbench writing assistant. Independent of the script
 * breakdown and the provider migration: it can be applied alone on a database with the base migrations.
 */
export const WRITING_CANDIDATE_MIGRATION = "20261016000200_writing_candidate";

/**
 * Lets writing_candidate_request store provider_key 'deepseek'. Needs the candidate table; independent of the script
 * breakdown and the Claude provider migration. DeepSeek title runs need no migration.
 */
export const WRITING_CANDIDATE_DEEPSEEK_MIGRATION = "20261017000100_writing_candidate_deepseek";

/**
 * Creates the automatic creation tables (auto_creation_run, _stage, _call, _resume). Additive and independent of the
 * script breakdown, provider and candidate migrations: it can be applied alone on a database with the base migrations.
 */
export const AUTO_CREATION_MIGRATION = "20261019000100_auto_creation";

/**
 * Series writing: project.writing_mode, the series-only 7–60 episode range and the series_writing_ tables. Independent of
 * the script breakdown, provider, candidate and automatic creation migrations: it needs only the base migrations.
 */
export const SERIES_WRITING_MIGRATION = "20261023000100_series_writing";

/**
 * Creator account isolation + usage-plan / ledger skeleton (phase 4). Additive; independent of script breakdown,
 * writing, auto-creation and series migrations. Requires only the seven base migrations (workspace, project).
 */
export const CREATOR_ACCOUNT_PLAN_MIGRATION = "20261118000100_creator_account_plan";

/**
 * UploadSession for user image uploads (storyboard source). Additive; creates upload_session only. Requires the seven
 * base migrations (project, asset, shot_revision). Independent of script breakdown / writing / auto-creation / series /
 * creator-plan migrations.
 */
export const UPLOAD_SESSION_MIGRATION = "20261119000100_upload_session";

/**
 * Staff accounts, one-time invites, and creator membership quotas.
 * Requires the creator-account migration. Does not set prices or quotas.
 */
export const STAFF_MEMBERSHIP_MIGRATION = "20261123000100_staff_membership";

export const FF_API_WRITING_MIGRATION = "20261205000100_writing_provider_ff_api";

export const ADMIN_WORK_ACTIONS_MIGRATION = "20261123000200_admin_work_actions";
export const FILM_PRODUCTION_MIGRATION = "20261207000100_film_production";
export const FILM_MEDIA_UPLOAD_MIGRATION = "20261207000200_film_media_upload";
export const OPERATOR_PERSONAL_OWNER_MIGRATION = "20261213000100_operator_personal_owner";
export const SHOT_VIDEO_PROMPT_MIGRATION = "20261214000100_shot_video_prompt";
export const BAILIAN_WRITING_MIGRATION = "20261216000100_bailian_writing";
export const DUBBING_ARCHIVE_MIGRATION = "20261217000100_dubbing_archive";
export const CASTING_RIGHTS_MIGRATION = "20261219000100_casting_rights";
export const FRAME_BOARD_MIGRATION = "20261219000200_frame_board";
export const AUTO_CREATION_FF_API_MIGRATION = "20261224000100_auto_creation_ff_api";
export const AUTO_CREATION_V22_MIGRATION = "20261226000100_auto_creation_v22";
export const AUTO_CREATION_V24_MIGRATION = "20261226000200_auto_creation_v24";
export const AUTO_CREATION_V25_MIGRATION = "20261226000300_auto_creation_v25";

/**
 * The only migrations a guarded single run may apply, each with the migrations it requires. Each is applied by its own
 * command; none of them takes the script breakdown (or anything else pending) along.
 */
export const GUARDED_SINGLE_MIGRATIONS: Readonly<Record<string, readonly string[]>> = {
  [FILM_PRODUCTION_MIGRATION]: BASE_MIGRATIONS,
  [FILM_MEDIA_UPLOAD_MIGRATION]: [...BASE_MIGRATIONS, FILM_PRODUCTION_MIGRATION],
  [WRITING_PROVIDER_MIGRATION]: BASE_MIGRATIONS,
  [FF_API_WRITING_MIGRATION]: [...BASE_MIGRATIONS, WRITING_PROVIDER_MIGRATION],
  [BAILIAN_WRITING_MIGRATION]: [...BASE_MIGRATIONS, WRITING_PROVIDER_MIGRATION, AUTO_CREATION_MIGRATION, FF_API_WRITING_MIGRATION],
  [AUTO_CREATION_FF_API_MIGRATION]: [
    ...BASE_MIGRATIONS, WRITING_PROVIDER_MIGRATION, AUTO_CREATION_MIGRATION, FF_API_WRITING_MIGRATION, BAILIAN_WRITING_MIGRATION,
  ],
  // The archive references project and asset. Both are present in the base schema.
  [DUBBING_ARCHIVE_MIGRATION]: BASE_MIGRATIONS,
  [CASTING_RIGHTS_MIGRATION]: [...BASE_MIGRATIONS, AUTO_CREATION_MIGRATION, CREATOR_ACCOUNT_PLAN_MIGRATION],
  [FRAME_BOARD_MIGRATION]: [...BASE_MIGRATIONS, AUTO_CREATION_MIGRATION, CREATOR_ACCOUNT_PLAN_MIGRATION, CASTING_RIGHTS_MIGRATION],
  [WRITING_CANDIDATE_MIGRATION]: BASE_MIGRATIONS,
  [WRITING_CANDIDATE_DEEPSEEK_MIGRATION]: [...BASE_MIGRATIONS, WRITING_CANDIDATE_MIGRATION],
  [AUTO_CREATION_MIGRATION]: BASE_MIGRATIONS,
  [AUTO_CREATION_V22_MIGRATION]: [...BASE_MIGRATIONS, AUTO_CREATION_MIGRATION],
  [AUTO_CREATION_V24_MIGRATION]: [...BASE_MIGRATIONS, AUTO_CREATION_MIGRATION, AUTO_CREATION_V22_MIGRATION],
  [AUTO_CREATION_V25_MIGRATION]: [...BASE_MIGRATIONS, AUTO_CREATION_MIGRATION, AUTO_CREATION_V22_MIGRATION, AUTO_CREATION_V24_MIGRATION],
  [SERIES_WRITING_MIGRATION]: BASE_MIGRATIONS,
  [CREATOR_ACCOUNT_PLAN_MIGRATION]: BASE_MIGRATIONS,
  [UPLOAD_SESSION_MIGRATION]: BASE_MIGRATIONS,
  [STAFF_MEMBERSHIP_MIGRATION]: [...BASE_MIGRATIONS, CREATOR_ACCOUNT_PLAN_MIGRATION],
  // All standard producer tables must exist when installing archive-vs-task serialization triggers.
  [ADMIN_WORK_ACTIONS_MIGRATION]: [...BASE_MIGRATIONS, WRITING_CANDIDATE_MIGRATION, AUTO_CREATION_MIGRATION, SERIES_WRITING_MIGRATION, CREATOR_ACCOUNT_PLAN_MIGRATION, STAFF_MEMBERSHIP_MIGRATION],
};

export async function runMigrations(
  pool: MigrationPool,
  directory = defaultMigrationDirectory(),
  options: MigrationOptions = {},
): Promise<MigrationResult> {
  const { before, only } = options;
  if (only && before !== undefined) throw new Error("A guarded single migration cannot be combined with before");
  const discovered = await discoverMigrations(directory);
  if (only) return runOnly(pool, discovered, only);
  const migrations = discovered
    .filter((migration) => before === undefined || migration.name.localeCompare(before) < 0);
  const result: MigrationResult = { applied: [], alreadyApplied: [] };
  const client = await pool.connect();
  let locked = false;

  try {
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_ID]);
    locked = true;

    await client.query(`CREATE TABLE IF NOT EXISTS schema_migration (
      name text PRIMARY KEY,
      checksum text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);

    const recorded = await client.query("SELECT name, checksum FROM schema_migration ORDER BY name");
    const checksums = new Map(recorded.rows.map((row) => [String(row.name), String(row.checksum)]));

    for (const migration of migrations) {
      const sql = await readFile(migration.path, "utf8");
      const checksum = createHash("sha256").update(sql).digest("hex");
      const existing = checksums.get(migration.name);

      if (existing) {
        if (existing !== checksum) {
          throw new Error(`Applied migration checksum mismatch: ${migration.name}`);
        }
        result.alreadyApplied.push(migration.name);
        continue;
      }

      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migration (name, checksum) VALUES ($1, $2)", [
          migration.name,
          checksum,
        ]);
        await client.query("COMMIT");
        result.applied.push(migration.name);
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }

    return result;
  } finally {
    try {
      if (locked) {
        await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_ID]);
      }
    } finally {
      client.release();
    }
  }
}

async function checksumOf(migration: MigrationFile): Promise<string> {
  return createHash("sha256").update(await readFile(migration.path, "utf8")).digest("hex");
}

async function runOnly(pool: MigrationPool, discovered: MigrationFile[], only: { name: string; requires: readonly string[] }): Promise<MigrationResult> {
  const target = discovered.find((migration) => migration.name === only.name);
  if (!target) throw new Error(`Migration not found: ${only.name}`);
  const files = new Map(discovered.map((migration) => [migration.name, migration]));
  for (const name of only.requires) {
    if (!files.has(name)) throw new Error(`Required migration not found: ${name}`);
  }
  const client = await pool.connect();
  let locked = false;
  try {
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_ID]);
    locked = true;
    // A guarded run never creates the ledger: a database without one has none of the required migrations either.
    const ledger = await client.query("SELECT to_regclass('schema_migration') IS NOT NULL AS present");
    if (ledger.rows[0]?.present !== true) throw new Error("Migration ledger missing: required migrations are not applied");
    const recorded = await client.query("SELECT name, checksum FROM schema_migration ORDER BY name");
    const checksums = new Map(recorded.rows.map((row) => [String(row.name), String(row.checksum)]));
    // Every recorded migration must still be the file it was applied from, as in a normal run.
    for (const [name, checksum] of checksums) {
      const file = files.get(name);
      if (file && await checksumOf(file) !== checksum) throw new Error(`Applied migration checksum mismatch: ${name}`);
    }
    const missing = only.requires.filter((name) => !checksums.has(name));
    if (missing.length > 0) throw new Error(`Required migrations not applied: ${missing.join(", ")}`);
    const sql = await readFile(target.path, "utf8");
    const checksum = createHash("sha256").update(sql).digest("hex");
    const leftPending = discovered.map((migration) => migration.name)
      .filter((name) => name !== target.name && !checksums.has(name));
    const existing = checksums.get(target.name);
    if (existing) {
      if (existing !== checksum) throw new Error(`Applied migration checksum mismatch: ${target.name}`);
      return { applied: [], alreadyApplied: [target.name], leftPending };
    }
    await client.query("BEGIN");
    try {
      await client.query(sql);
      await client.query("INSERT INTO schema_migration (name, checksum) VALUES ($1, $2)", [target.name, checksum]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
    return { applied: [target.name], alreadyApplied: [], leftPending };
  } finally {
    try {
      if (locked) await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_ID]);
    } finally {
      client.release();
    }
  }
}
