import {
  assertProductionEpisodeSet,
  assertSeriesEpisodeSet,
  assertReviewTransition,
  canonicalInputHash,
  composeShotVideoPrompt,
  type ReviewStatus,
} from "@ai-drama/domain";
import type { PoolClient, QueryResultRow } from "pg";
import { RETAINED_AUTO_STORYBOARD_IMAGE_FILTER } from "./auto-episode-storyboard-media";
import { PersistenceError, type DatabasePool } from "./job-service";
import { projectEpisodePlanIn } from "./episode-plan";
import { assertWorkbenchScript, assertWorkbenchStoryApproval, invalidateWorkbenchDependents } from "./script-workbench-validation";
import { isShortSequelOriginalEpisode, shortSequelEpisodesIn, staleShortSequelDraftsIn } from "./short-sequel";
import { affectedSequelStoryPlans } from "./short-sequel-lineage";
import {
  affectedScriptConsumerIds,
  insertScriptDependencies,
  validateScriptDependencyBinding,
  type ScriptDependencyBinding,
} from "./script-dependencies";

export interface RevisionCreated {
  revisionId: string;
  revisionNo: number;
  contentHash: string;
  rowVersion: number;
}

export interface ReviewTransitioned {
  reviewVersion: number;
  rowVersion: number;
}

export interface StoryRevisionView {
  id: string;
  projectId: string;
  revisionNo: number;
  content: unknown;
  contentHash: string;
  reviewStatus: string;
  freshnessStatus: string;
  staleReason: string | null;
  staleFromRef: string | null;
  reviewVersion: number;
  reviewedBy: string | null;
  reviewedAt: string | null;
  reviewNote: string | null;
  createdBy: string;
  createdAt: string;
}

export interface StoryRevisionPage {
  items: StoryRevisionView[];
  nextCursor: string | null;
}

export interface EpisodeSummary {
  id: string;
  projectId: string;
  episodeNo: number;
  title: string;
  rowVersion: number;
  currentScriptRevisionId: string | null;
  approvedScriptRevisionId: string | null;
  currentScriptReviewStatus: string | null;
  currentScriptFreshnessStatus: string | null;
}

export interface ScriptRevisionView {
  id: string;
  episodeId: string;
  projectId: string;
  revisionNo: number;
  sourceStoryRevisionId: string;
  content: unknown;
  contentHash: string;
  reviewStatus: string;
  freshnessStatus: string;
  reviewVersion: number;
  createdBy: string;
  createdAt: string;
}

export interface ScriptRevisionPage {
  items: ScriptRevisionView[];
  nextCursor: string | null;
}

export type TextEntityKind = "character" | "location";

export interface CurrentRevisionSummary {
  reviewVersion: number;
  reviewStatus: string;
  freshnessStatus: string;
}

export interface TextAggregatePointers {
  entityId: string;
  projectId: string;
  /** Characters and locations only: the entity's display name, so a reader need not show its id. */
  name?: string;
  episodeId?: string;
  sceneId?: string;
  rowVersion: number;
  currentRevisionId: string | null;
  approvedRevisionId: string | null;
}

export interface TextAggregateSummary extends TextAggregatePointers {
  currentRevision: CurrentRevisionSummary | null;
  /** Opt-in display data for a page of the existing shot collection. */
  storyboard?: ShotStoryboardView;
}

interface ShotStoryboardView {
  ordinal: number;
  shotType: string;
  camera: string;
  action: string;
  dialogue: string | null;
  durationHint: string | null;
  plannedDurationMs: number | null;
  promptText: string;
  videoPrompt: string | null;
  sourceScene: string;
  location: string | null;
  characters: Array<{ id: string; name: string; assetId: string | null }>;
  candidates: Array<{ id: string; kind: "IMAGE" | "VIDEO"; storageProvider: "s3" | "mock-object-store"; status: string }>;
  selectedAssetId: string | null;
}

export interface TextAggregatePage {
  items: TextAggregateSummary[];
  nextCursor: string | null;
}

export interface TextEntityRevisionView {
  id: string;
  entityId: string;
  revisionNo: number;
  content: unknown;
  contentHash: string;
  sourceScriptRevisionId: string;
  reviewStatus: string;
  freshnessStatus: string;
  reviewVersion: number;
  /** The reviewer's note (for example why a revision was returned); null when none was written. */
  reviewNote: string | null;
  createdAt: string;
}

export interface TextEntityCreated extends RevisionCreated {
  entityId: string;
}

export interface SceneRevisionInput {
  workspaceId: string;
  projectId: string;
  episodeId: string;
  sceneId?: string;
  sourceScriptRevisionId: string;
  locationRevisionId?: string | null;
  ordinal: number;
  heading: string;
  timeOfDay?: string | null;
  summary: string;
  createdBy: string;
  expectedVersion: number;
  traceId?: string;
}

export interface ShotRevisionInput {
  workspaceId: string;
  projectId: string;
  sceneId: string;
  shotId?: string;
  sourceSceneRevisionId: string;
  ordinal: number;
  shotType: string;
  camera: string;
  action: string;
  dialogue?: string | null;
  durationHint?: string | null;
  /**
   * Planned seconds × 1000, 1000–15000 (shot_revision.planned_duration_ms, migration 20261012000100_script_breakdown).
   * A writing plan, never a measured length. Null or absent writes no value and needs no migration.
   */
  plannedDurationMs?: number | null;
  promptText: string;
  /** Independent motion prompt. Absent or blank writes nothing and needs no migration. */
  videoPrompt?: string | null;
  createdBy: string;
  expectedVersion: number;
  traceId?: string;
}

function validatePageLimit(limit: number): void {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new PersistenceError("VALIDATION_ERROR", "Collection page size must be between 1 and 100");
  }
}

type CursorScope = Record<string, string> & { kind: string };
function isValidTimestampCursor(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{6})Z$/.exec(value);
  if (!match) return false;
  const [, yearText, monthText, dayText, hourText, minuteText, secondText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  if (year < 1 || month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day >= 1 && day <= days[month - 1]!;
}

function isValidScopedSort(value: string): boolean {
  const match = /^([01]):([0-9]+)$/.exec(value);
  if (!match) return false;
  const group = Number(match[1]);
  const ordinal = Number(match[2]);
  return Number.isSafeInteger(ordinal) && ordinal <= 2_147_483_647 &&
    ((group === 0 && ordinal >= 1) || (group === 1 && ordinal === 0));
}

function decodeCollectionCursor(cursor: string | undefined, scope: CursorScope) {
  if (cursor === undefined) return undefined;
  try {
    const value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Record<string, unknown>;
    if (value.v !== 1 || typeof value.sort !== "string" ||
        typeof value.id !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value.id) ||
        Object.entries(scope).some(([key, expected]) => value[key] !== expected) ||
        ((scope.kind === "scene" || scope.kind === "shot") && !isValidScopedSort(value.sort)) ||
        ((scope.kind === "character" || scope.kind === "location") &&
          !isValidTimestampCursor(value.sort))) {
      throw new Error("invalid");
    }
    return { sort: value.sort, id: value.id };
  } catch {
    throw new PersistenceError("VALIDATION_ERROR", "Collection cursor is invalid for this scope");
  }
}

function mapAggregate(
  row: QueryResultRow, entityId: string, projectId: string,
  episodeId?: string, sceneId?: string,
): TextAggregateSummary {
  return {
    entityId, projectId, ...(episodeId ? { episodeId } : {}), ...(sceneId ? { sceneId } : {}),
    ...(typeof row.name === "string" ? { name: row.name } : {}),
    rowVersion: Number(row.row_version),
    currentRevisionId: row.current_revision_id === null ? null : String(row.current_revision_id),
    approvedRevisionId: row.approved_revision_id === null ? null : String(row.approved_revision_id),
    currentRevision: row.current_revision_id === null || row.review_version === undefined ? null : {
      reviewVersion: Number(row.review_version), reviewStatus: String(row.review_status),
      freshnessStatus: String(row.freshness_status),
    },
  };
}

function mapAggregatePointers(
  row: QueryResultRow, entityId: string, projectId: string,
  episodeId?: string, sceneId?: string,
): TextAggregatePointers {
  const { currentRevision: _currentRevision, ...pointers } =
    mapAggregate(row, entityId, projectId, episodeId, sceneId);
  return pointers;
}

function collectionPage(
  rows: QueryResultRow[], limit: number, scope: CursorScope,
): TextAggregatePage {
  const page = rows.slice(0, limit);
  const items = page.map((row) => ({
    ...mapAggregate(row, String(row.id), String(scope.projectId), scope.episodeId, scope.sceneId),
    ...(row.storyboard ? { storyboard: row.storyboard as ShotStoryboardView } : {}),
  }));
  const last = page.at(-1);
  const nextCursor = rows.length > limit && last ? Buffer.from(JSON.stringify({
    v: 1, ...scope,
    sort: String(last.cursor_sort),
    id: String(last.id),
  })).toString("base64url") : null;
  return { items, nextCursor };
}

async function writeShotVideoPrompt(client: PoolClient, input: { revisionId: string; workspaceId: string; projectId: string; prompt: string; required?: boolean; fill?: boolean }): Promise<"written" | "kept" | "skipped"> {
  const text = input.prompt.trim();
  if (!text) return "skipped";
  if (text.length > 4000) throw new PersistenceError("VALIDATION_ERROR", "视频提示词过长，没有保存。");
  const ready = await client.query<{ ready: boolean }>(`SELECT to_regclass('shot_video_prompt') IS NOT NULL AS ready`);
  if (ready.rows[0]?.ready !== true) {
    if (input.required) throw new PersistenceError("VALIDATION_ERROR", "视频提示词还不能保存，需要先完成存储迁移。");
    return "skipped";
  }
  if (input.fill) {
    const inserted = await client.query(
      `INSERT INTO shot_video_prompt (shot_revision_id, workspace_id, project_id, prompt)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (shot_revision_id) DO NOTHING
       RETURNING shot_revision_id`,
      [input.revisionId, input.workspaceId, input.projectId, text],
    );
    return inserted.rowCount ? "written" : "kept";
  }
  await client.query(
    `INSERT INTO shot_video_prompt (shot_revision_id, workspace_id, project_id, prompt)
     VALUES ($1,$2,$3,$4)
     ON CONFLICT (shot_revision_id) DO UPDATE SET prompt = EXCLUDED.prompt`,
    [input.revisionId, input.workspaceId, input.projectId, text],
  );
  return "written";
}

/** The optional drafts are not installed everywhere. The regular shot list has no dependency on either. */
async function storyboardPage(client: PoolClient, collection: string, values: unknown[]) {
  const { rows: [tables] } = await client.query(`SELECT
    to_regclass('character_reference_selection') IS NOT NULL AS portraits,
    to_regclass('shot_video_prompt') IS NOT NULL AS video,
    obj_description(to_regclass('comfyui_shot_image_selection'),'pg_class')='ads.comfyui.shot-image-selection.v1' AS selections`);
  const videoSelect = tables?.video === true
    ? `(SELECT prompt FROM shot_video_prompt WHERE shot_revision_id = revision.id)`
    : "NULL::text";
  const portraitJoin = tables?.portraits === true ? `LEFT JOIN character_reference_selection portrait
    ON portrait.character_id = character.id AND portrait.source_character_revision_id = person_revision.id
    AND portrait.workspace_id = $1 AND portrait.project_id = $2
    LEFT JOIN asset portrait_asset ON portrait_asset.id = portrait.asset_id
    AND portrait_asset.workspace_id = $1 AND portrait_asset.project_id = $2
    AND portrait_asset.status = 'ACTIVE' AND portrait_asset.review_status = 'APPROVED'
    AND portrait_asset.reviewed_content_hash = portrait_asset.checksum_sha256
    AND portrait_asset.mime_type = 'image/png' AND portrait_asset.storage_provider = 'mock-object-store'` : "";
  const selection = tables?.selections === true ? `(SELECT chosen.asset_id FROM comfyui_shot_image_selection chosen
    JOIN asset ON asset.id = chosen.asset_id AND asset.workspace_id = chosen.workspace_id
      AND asset.project_id = chosen.project_id AND asset.source_shot_revision_id = chosen.shot_revision_id
      AND asset.status = 'ACTIVE' AND asset.review_status <> 'REJECTED' AND asset.kind = 'IMAGE'
      AND asset.checksum_sha256 = chosen.asset_checksum_sha256
    JOIN generation_job job ON job.id = asset.source_generation_job_id AND job.workspace_id = $1 AND job.project_id = $2
      AND job.source_shot_revision_id = revision.id AND job.state = 'SUCCEEDED'
    WHERE chosen.workspace_id = $1 AND chosen.project_id = $2 AND chosen.shot_revision_id = revision.id
      AND shot_page.approved_revision_id = revision.id AND revision.review_status = 'APPROVED'
      AND revision.freshness_status = 'CURRENT'
      AND (job.input_snapshot #>> '{configuration,providerKey}' = 'comfyui' OR (${RETAINED_AUTO_STORYBOARD_IMAGE_FILTER})))` : "NULL::uuid";
  return client.query<QueryResultRow>(`WITH shot_page AS (${collection})
    SELECT shot_page.*, CASE WHEN revision.id IS NULL THEN NULL ELSE jsonb_build_object(
      'ordinal', revision.ordinal, 'shotType', revision.shot_type, 'camera', revision.camera,
      'action', revision.action, 'dialogue', revision.dialogue, 'durationHint', revision.duration_hint,
      'plannedDurationMs', (to_jsonb(revision)->>'planned_duration_ms')::int, 'promptText', revision.prompt_text,
      'videoPrompt', ${videoSelect},
      'sourceScene', source.heading, 'location', location.name, 'characters', COALESCE(refs.items, '[]'::jsonb),
      'candidates', COALESCE(media.items, '[]'::jsonb), 'selectedAssetId', selection.asset_id
    ) END AS storyboard
    FROM shot_page
    LEFT JOIN shot_revision revision ON revision.id = shot_page.current_revision_id
    LEFT JOIN scene_revision source ON source.id = revision.source_scene_revision_id
      AND source.workspace_id = $1 AND source.project_id = $2
    LEFT JOIN location_revision setting ON setting.id = source.location_revision_id
      AND setting.workspace_id = $1 AND setting.project_id = $2
    LEFT JOIN location ON location.id = setting.location_id AND location.workspace_id = $1 AND location.project_id = $2
    LEFT JOIN LATERAL (SELECT ${selection} AS asset_id) selection ON true
    LEFT JOIN LATERAL (SELECT jsonb_agg(jsonb_build_object('id', item.id, 'name', item.name,
      'assetId', item.asset_id) ORDER BY item.name, item.id) AS items FROM (
        SELECT character.id, character.name, ${tables?.portraits === true ? "portrait_asset.id" : "NULL::uuid"} AS asset_id
        FROM shot_character_reference ref
        JOIN character_revision person_revision ON person_revision.id = ref.character_revision_id
          AND person_revision.workspace_id = $1 AND person_revision.project_id = $2
        JOIN character ON character.id = person_revision.character_id AND character.workspace_id = $1 AND character.project_id = $2
        ${portraitJoin}
        WHERE ref.shot_revision_id = revision.id AND ref.workspace_id = $1 AND ref.project_id = $2
        ORDER BY character.name, character.id LIMIT 9
      ) item) refs ON true
    LEFT JOIN LATERAL (SELECT jsonb_agg(jsonb_build_object('id', item.id, 'kind', item.kind,
      'storageProvider', item.storage_provider, 'status', item.status) ORDER BY item.selected DESC, item.created_at DESC, item.id DESC) AS items FROM (
        SELECT asset.id, asset.kind, asset.storage_provider, asset.status, asset.created_at,
          (asset.id IS NOT DISTINCT FROM selection.asset_id) AS selected
        FROM asset WHERE asset.workspace_id = $1 AND asset.project_id = $2
          AND asset.source_shot_revision_id = revision.id AND asset.status IN ('ACTIVE', 'STALE', 'SUPERSEDED')
          AND asset.storage_provider IN ('mock-object-store', 's3')
          AND ((asset.kind = 'IMAGE' AND asset.mime_type IN ('image/png', 'image/jpeg', 'image/webp'))
            OR (asset.kind = 'VIDEO' AND asset.mime_type = 'video/mp4'))
        ORDER BY selected DESC, asset.created_at DESC, asset.id DESC LIMIT 9
      ) item) media ON true
    ORDER BY (revision.id IS NULL)::int, COALESCE(revision.ordinal, 0), shot_page.id`, values);
}

async function withTransaction<T>(
  pool: DatabasePool,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    try {
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  } finally {
    client.release();
  }
}

async function lockAggregateForRevision(
  client: PoolClient,
  table: "project" | "episode" | "shot",
  id: string,
  workspaceId: string,
  expectedVersion: number,
): Promise<void> {
  await lockProjectForAggregate(client, table, id, workspaceId);
  const versionColumn = table === "project" ? "version" : "row_version";
  const result = await client.query<{ aggregate_version: number } & QueryResultRow>(
    `SELECT ${versionColumn} AS aggregate_version FROM ${table}
      WHERE id = $1 AND workspace_id = $2
      FOR UPDATE`,
    [id, workspaceId],
  );
  const row = result.rows[0];
  if (!row) throw new PersistenceError("NOT_FOUND", "Aggregate not found");
  if (row.aggregate_version !== expectedVersion) {
    throw new PersistenceError("REVISION_CONFLICT", "Aggregate version did not match");
  }
}

async function bumpPointer(
  client: PoolClient,
  table: "project" | "episode" | "character" | "location" | "scene" | "shot",
  id: string,
  workspaceId: string,
  expectedVersion: number,
  column: string,
  revisionId: string,
): Promise<number> {
  const versionColumn = table === "project" ? "version" : "row_version";
  const result = await client.query<{ aggregate_version: number } & QueryResultRow>(
    `UPDATE ${table}
        SET ${column} = $4, ${versionColumn} = ${versionColumn} + 1, updated_at = now()
      WHERE id = $1 AND workspace_id = $2 AND ${versionColumn} = $3
      RETURNING ${versionColumn} AS aggregate_version`,
    [id, workspaceId, expectedVersion, revisionId],
  );
  const row = result.rows[0];
  if (!row) throw new PersistenceError("REVISION_CONFLICT", "Aggregate version did not match");
  return row.aggregate_version;
}

export class TextChainService {
  constructor(private readonly pool: DatabasePool) {}

  async listTextEntities(
    kind: TextEntityKind, workspaceId: string, projectId: string, cursor?: string, limit = 20,
  ): Promise<TextAggregatePage> {
    validatePageLimit(limit);
    const after = decodeCollectionCursor(cursor, { kind, workspaceId, projectId });
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const project = await client.query(
        "SELECT 1 FROM project WHERE id = $1 AND workspace_id = $2",
        [projectId, workspaceId],
      );
      if (!project.rows[0]) throw new PersistenceError("NOT_FOUND", "Project not found");
      const values: unknown[] = [workspaceId, projectId, limit + 1];
      let afterSql = "";
      if (after) {
        values.push(after.sort, after.id);
        afterSql = "AND (parent.created_at, parent.id) > ($4::timestamptz, $5::uuid)";
      }
      const result = await client.query<QueryResultRow>(
        `SELECT parent.id, parent.name, parent.row_version, parent.current_revision_id,
                parent.approved_revision_id,
                to_char(parent.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_sort,
                revision.review_version,
                revision.review_status, revision.freshness_status
           FROM ${kind} parent
           LEFT JOIN ${kind}_revision revision ON revision.id = parent.current_revision_id
          WHERE parent.workspace_id = $1 AND parent.project_id = $2
            AND parent.archived_at IS NULL ${afterSql}
          ORDER BY parent.created_at, parent.id LIMIT $3`, values,
      );
      await client.query("COMMIT");
      return collectionPage(result.rows, limit, { kind, workspaceId, projectId });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }

  async listScenes(
    workspaceId: string, projectId: string, episodeId: string, cursor?: string, limit = 20,
  ): Promise<TextAggregatePage> {
    return this.listScopedAggregates("scene", workspaceId, projectId, episodeId, undefined, cursor, limit);
  }

  async listShots(
    workspaceId: string, projectId: string, episodeId: string, sceneId: string,
    cursor?: string, limit = 20, includeStoryboard = false,
  ): Promise<TextAggregatePage> {
    return this.listScopedAggregates("shot", workspaceId, projectId, episodeId, sceneId, cursor, limit, includeStoryboard);
  }

  private async listScopedAggregates(
    kind: "scene" | "shot", workspaceId: string, projectId: string, episodeId: string,
    sceneId: string | undefined, cursor: string | undefined, limit: number, includeStoryboard = false,
  ): Promise<TextAggregatePage> {
    validatePageLimit(limit);
    const scope = { kind, workspaceId, projectId, episodeId, ...(sceneId ? { sceneId } : {}) };
    const after = decodeCollectionCursor(cursor, scope);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const parent = await client.query(
        sceneId
          ? `SELECT 1 FROM scene WHERE id=$1 AND workspace_id=$2 AND project_id=$3 AND episode_id=$4`
          : `SELECT 1 FROM episode WHERE id=$1 AND workspace_id=$2 AND project_id=$3`,
        sceneId ? [sceneId, workspaceId, projectId, episodeId] : [episodeId, workspaceId, projectId],
      );
      if (!parent.rows[0]) throw new PersistenceError("NOT_FOUND", `${sceneId ? "Scene" : "Episode"} not found`);
      const values: unknown[] = [workspaceId, projectId, episodeId, limit + 1];
      let scopeSql = "";
      if (sceneId) { values.push(sceneId); scopeSql = "AND parent.scene_id = $5"; }
      let afterSql = "";
      if (after) {
        const [group, ordinal] = after.sort.split(":").map(Number);
        values.push(group, ordinal, after.id);
        const n = values.length;
        afterSql = `AND ((revision.id IS NULL)::int, COALESCE(revision.ordinal, 0), parent.id)
          > ($${n - 2}::int, $${n - 1}::int, $${n}::uuid)`;
      }
      const collection = `SELECT parent.id, parent.row_version, parent.current_revision_id, parent.approved_revision_id,
                parent.episode_id, ${kind === "shot" ? "parent.scene_id," : ""}
                revision.ordinal, revision.review_version, revision.review_status, revision.freshness_status,
                concat((revision.id IS NULL)::int, ':', COALESCE(revision.ordinal, 0)) AS cursor_sort
           FROM ${kind} parent
           LEFT JOIN ${kind}_revision revision ON revision.id = parent.current_revision_id
          WHERE parent.workspace_id=$1 AND parent.project_id=$2 AND parent.episode_id=$3
            AND parent.archived_at IS NULL ${scopeSql} ${afterSql}
          ORDER BY (revision.id IS NULL)::int, COALESCE(revision.ordinal, 0), parent.id LIMIT $4`;
      const result = includeStoryboard && kind === "shot"
        ? await storyboardPage(client, collection, values)
        : await client.query<QueryResultRow>(collection, values);
      await client.query("COMMIT");
      return collectionPage(result.rows, limit, scope);
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
  }

  async createTextEntityRevisionInTransaction(
    client: PoolClient,
    input: {
      kind: TextEntityKind;
      workspaceId: string;
      projectId: string;
      entityId?: string;
      name?: string;
      sourceScriptRevisionId: string;
      content: Record<string, unknown>;
      createdBy: string;
      expectedVersion: number;
      traceId?: string;
    },
  ): Promise<TextEntityCreated> {
    const { kind, workspaceId, projectId } = input;
    const revisionTable = `${kind}_revision`;
    const edgeTable = `${kind}_revision_script_source`;
    const entityColumn = `${kind}_id`;
    await lockProject(client, projectId, workspaceId);
    let entityId = input.entityId;
    let revisionNo = 1;
    let parentVersion: number | undefined;
    let previousCurrentId: string | null = null;
    if (entityId) {
      const parent = await client.query<{
        row_version: number; current_revision_id: string | null;
      } & QueryResultRow>(
        `SELECT row_version, current_revision_id FROM ${kind}
          WHERE id = $1 AND project_id = $2 AND workspace_id = $3 AND archived_at IS NULL FOR UPDATE`,
        [entityId, projectId, workspaceId],
      );
      if (!parent.rows[0]) throw new PersistenceError("NOT_FOUND", "Entity not found");
      parentVersion = parent.rows[0].row_version;
      previousCurrentId = parent.rows[0].current_revision_id;
    }
    const source = await client.query(
      `SELECT sr.id FROM script_revision sr
         JOIN episode e ON e.id = sr.episode_id AND e.workspace_id = sr.workspace_id
        WHERE sr.id = $1 AND sr.project_id = $2 AND sr.workspace_id = $3
          AND e.current_script_revision_id = sr.id
          AND e.approved_script_revision_id = sr.id
          AND sr.review_status = 'APPROVED' AND sr.freshness_status = 'CURRENT'
        FOR SHARE OF sr, e`,
      [input.sourceScriptRevisionId, projectId, workspaceId],
    );
    if (!source.rows[0]) {
      throw new PersistenceError("SCRIPT_REVIEW_REQUIRED", "Source script must be current and approved");
    }
    if (entityId) {
      if (parentVersion !== input.expectedVersion) {
        throw new PersistenceError("REVISION_CONFLICT", "Aggregate version did not match");
      }
      const next = await client.query<{ revision_no: number } & QueryResultRow>(
        `SELECT COALESCE(MAX(revision_no), 0)::int + 1 AS revision_no FROM ${revisionTable}
          WHERE ${entityColumn} = $1`,
        [entityId],
      );
      revisionNo = next.rows[0]?.revision_no ?? 1;
    } else {
      const version = await client.query<{ version: number } & QueryResultRow>(
        "SELECT version FROM project WHERE id = $1 AND workspace_id = $2 FOR UPDATE",
        [projectId, workspaceId],
      );
      if (version.rows[0]?.version !== input.expectedVersion) {
        throw new PersistenceError("REVISION_CONFLICT", "Project version did not match");
      }
      const parent = await client.query<{ id: string } & QueryResultRow>(
        `INSERT INTO ${kind} (workspace_id, project_id, name) VALUES ($1,$2,$3) RETURNING id`,
        [workspaceId, projectId, input.name],
      );
      entityId = parent.rows[0]?.id;
      if (!entityId) throw new PersistenceError("REVISION_CREATE_FAILED", "Entity was not created");
      await client.query("UPDATE project SET version = version + 1, updated_at = now() WHERE id = $1 AND workspace_id = $2", [
        projectId, workspaceId,
      ]);
    }
    const contentHash = canonicalInputHash({
      schema: `m2.${kind}.revision.v1`,
      sourceScriptRevisionId: input.sourceScriptRevisionId,
      content: input.content,
    });
    const created = await client.query<{ id: string } & QueryResultRow>(
      `INSERT INTO ${revisionTable}
        (workspace_id, project_id, ${entityColumn}, revision_no, content_json, content_hash, created_by)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7) RETURNING id`,
      [workspaceId, projectId, entityId, revisionNo, JSON.stringify(input.content), contentHash, input.createdBy],
    );
    const revisionId = created.rows[0]?.id;
    if (!revisionId) throw new PersistenceError("REVISION_CREATE_FAILED", "Revision was not created");
    await client.query(
      `INSERT INTO ${edgeTable}
        (workspace_id, project_id, ${entityColumn.replace("_id", "_revision_id")}, script_revision_id)
       VALUES ($1,$2,$3,$4)`,
      [workspaceId, projectId, revisionId, input.sourceScriptRevisionId],
    );
    const rowVersion = await bumpPointer(
      client, kind, entityId, workspaceId, input.entityId ? input.expectedVersion : 1,
      "current_revision_id", revisionId,
    );
    await emitCurrentRevisionEvent(
      client, workspaceId, projectId, kind === "character" ? "Character" : "Location",
      entityId, revisionId, rowVersion, input.traceId ?? "m2-text-chain",
    );
    if (previousCurrentId) {
      const traceId = input.traceId ?? "m2-text-chain";
      if (await staleFromTextEntity(client, kind, workspaceId, previousCurrentId, traceId)) {
        await enqueueStaleRecalculation(
          client, workspaceId, projectId, `SOURCE_${kind.toUpperCase()}_REPLACED`,
          `${kind}_revision:${previousCurrentId}`,
        );
      }
    }
    return { entityId, revisionId, revisionNo, contentHash, rowVersion };
  }

  async listTextEntityRevisions(
    kind: TextEntityKind, workspaceId: string, projectId: string, entityId: string,
  ): Promise<{ aggregate: TextAggregatePointers; items: TextEntityRevisionView[] }> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const parent = await client.query<QueryResultRow>(
        `SELECT row_version, current_revision_id, approved_revision_id FROM ${kind}
          WHERE id = $1 AND project_id = $2 AND workspace_id = $3`,
        [entityId, projectId, workspaceId],
      );
      if (!parent.rows[0]) throw new PersistenceError("NOT_FOUND", "Entity not found");
      const rows = await client.query<QueryResultRow>(
        `SELECT r.id, r.revision_no, r.content_json, r.content_hash, r.review_status,
                r.freshness_status, r.review_version, r.review_note, r.created_at, edge.script_revision_id
           FROM ${kind} parent
           JOIN ${kind}_revision r ON r.${kind}_id = parent.id
           JOIN ${kind}_revision_script_source edge ON edge.${kind}_revision_id = r.id
          WHERE parent.id = $1 AND parent.project_id = $2 AND parent.workspace_id = $3
          ORDER BY r.revision_no DESC`,
        [entityId, projectId, workspaceId],
      );
      await client.query("COMMIT");
      const aggregate = mapAggregatePointers(parent.rows[0]!, entityId, projectId);
      return { aggregate, items: rows.rows.map((row) => ({
        id: String(row.id), entityId, revisionNo: Number(row.revision_no),
        content: row.content_json, contentHash: String(row.content_hash),
        sourceScriptRevisionId: String(row.script_revision_id),
        reviewStatus: String(row.review_status), freshnessStatus: String(row.freshness_status),
        reviewVersion: Number(row.review_version),
        reviewNote: row.review_note === null || row.review_note === undefined ? null : String(row.review_note),
        createdAt: new Date(row.created_at as Date).toISOString(),
      })) };
    } catch (error) { await client.query("ROLLBACK"); throw error; } finally {
      client.release();
    }
  }

  async reviewTextEntityInTransaction(
    client: PoolClient,
    input: {
      kind: TextEntityKind; workspaceId: string; projectId: string; entityId: string;
      revisionId: string; expectedVersion: number; expectedReviewVersion: number;
      to: ReviewStatus; reviewedBy: string; reviewNote?: string | null; traceId?: string;
    },
  ): Promise<ReviewTransitioned> {
    const { kind } = input;
    const scoped = await client.query(
      `SELECT 1 FROM ${kind}_revision r JOIN ${kind} parent ON parent.id = r.${kind}_id
        WHERE r.id = $1 AND parent.id = $2 AND parent.project_id = $3 AND parent.workspace_id = $4`,
      [input.revisionId, input.entityId, input.projectId, input.workspaceId],
    );
    if (!scoped.rows[0]) throw new PersistenceError("NOT_FOUND", "Revision not found in project");
    if (input.to === "APPROVED") {
      await approveEntityRevisionInTransaction(client, {
        workspaceId: input.workspaceId, parentId: input.entityId,
        revisionId: input.revisionId, expectedVersion: input.expectedVersion,
        expectedReviewVersion: input.expectedReviewVersion, reviewedBy: input.reviewedBy,
        reviewNote: input.reviewNote, traceId: input.traceId,
        parentTable: kind, revisionTable: `${kind}_revision`,
      });
      return { reviewVersion: input.expectedReviewVersion + 1, rowVersion: input.expectedVersion + 1 };
    }
    return this.transitionReviewInTransaction(client, {
      table: `${kind}_revision`, revisionId: input.revisionId,
      workspaceId: input.workspaceId, expectedVersion: input.expectedVersion,
      expectedReviewVersion: input.expectedReviewVersion, to: input.to,
      reviewedBy: input.to === "REJECTED" ? input.reviewedBy : undefined,
      reviewNote: input.reviewNote, traceId: input.traceId,
    });
  }

  async createSceneRevisionInTransaction(
    client: PoolClient, input: SceneRevisionInput,
  ): Promise<TextEntityCreated> {
    await lockProject(client, input.projectId, input.workspaceId);
    let sceneId = input.sceneId;
    let revisionNo = 1;
    let previousCurrentId: string | null = null;
    if (sceneId) {
      const parent = await client.query<{
        row_version: number; current_revision_id: string | null;
      } & QueryResultRow>(
        `SELECT row_version, current_revision_id FROM scene
          WHERE id = $1 AND workspace_id = $2 AND project_id = $3
            AND episode_id = $4 AND archived_at IS NULL FOR UPDATE`,
        [sceneId, input.workspaceId, input.projectId, input.episodeId],
      );
      if (!parent.rows[0]) throw new PersistenceError("NOT_FOUND", "Scene not found");
      if (parent.rows[0].row_version !== input.expectedVersion) {
        throw new PersistenceError("REVISION_CONFLICT", "Scene version did not match");
      }
      previousCurrentId = parent.rows[0].current_revision_id;
      revisionNo = (await client.query<{ revision_no: number } & QueryResultRow>(
        "SELECT COALESCE(MAX(revision_no),0)::int + 1 AS revision_no FROM scene_revision WHERE scene_id = $1",
        [sceneId],
      )).rows[0]?.revision_no ?? 1;
    } else {
      const parent = await client.query<{ row_version: number } & QueryResultRow>(
        `SELECT row_version FROM episode WHERE id = $1 AND workspace_id = $2 AND project_id = $3
          FOR UPDATE`,
        [input.episodeId, input.workspaceId, input.projectId],
      );
      if (!parent.rows[0]) throw new PersistenceError("NOT_FOUND", "Episode not found");
      if (parent.rows[0].row_version !== input.expectedVersion) {
        throw new PersistenceError("REVISION_CONFLICT", "Episode version did not match");
      }
    }
    const source = await client.query(
      `SELECT 1 FROM script_revision script
         JOIN episode ON episode.id = script.episode_id
          AND episode.workspace_id = script.workspace_id
          AND episode.project_id = script.project_id
        WHERE script.id = $1 AND script.workspace_id = $2 AND script.project_id = $3
          AND script.episode_id = $4
          AND episode.current_script_revision_id = script.id
          AND episode.approved_script_revision_id = script.id
          AND script.review_status = 'APPROVED' AND script.freshness_status = 'CURRENT'
        FOR SHARE OF script`,
      [input.sourceScriptRevisionId, input.workspaceId, input.projectId, input.episodeId],
    );
    if (!source.rows[0]) {
      throw new PersistenceError("SCRIPT_REVIEW_REQUIRED", "Scene requires the current approved script");
    }
    if (input.locationRevisionId) {
      const location = await client.query(
        `SELECT 1 FROM location_revision revision
           JOIN location ON location.id = revision.location_id
            AND location.workspace_id = revision.workspace_id
            AND location.project_id = revision.project_id
          WHERE revision.id = $1 AND revision.workspace_id = $2 AND revision.project_id = $3
            AND revision.review_status = 'APPROVED' AND revision.freshness_status = 'CURRENT'
            AND location.current_revision_id = revision.id
            AND location.approved_revision_id = revision.id
          FOR SHARE OF location, revision`,
        [input.locationRevisionId, input.workspaceId, input.projectId],
      );
      if (!location.rows[0]) {
        throw new PersistenceError("REVIEW_REQUIRED", "Scene location must be current and approved");
      }
    }
    if (!sceneId) {
      sceneId = (await client.query<{ id: string } & QueryResultRow>(
        `INSERT INTO scene (workspace_id, project_id, episode_id) VALUES ($1,$2,$3) RETURNING id`,
        [input.workspaceId, input.projectId, input.episodeId],
      )).rows[0]?.id;
      if (!sceneId) throw new PersistenceError("REVISION_CREATE_FAILED", "Scene was not created");
      await client.query(
        "UPDATE episode SET row_version = row_version + 1, updated_at = now() WHERE id = $1",
        [input.episodeId],
      );
    }
    const contentHash = canonicalInputHash({
      schema: "m2.scene.revision.v1",
      sourceScriptRevisionId: input.sourceScriptRevisionId,
      locationRevisionId: input.locationRevisionId ?? null,
      ordinal: input.ordinal, heading: input.heading,
      timeOfDay: input.timeOfDay ?? null, summary: input.summary,
    });
    const revisionId = (await client.query<{ id: string } & QueryResultRow>(
      `INSERT INTO scene_revision
        (workspace_id, project_id, episode_id, scene_id, revision_no,
         source_script_revision_id, location_revision_id, ordinal, heading,
         time_of_day, summary, content_hash, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
      [input.workspaceId, input.projectId, input.episodeId, sceneId, revisionNo,
        input.sourceScriptRevisionId, input.locationRevisionId ?? null,
        input.ordinal, input.heading, input.timeOfDay ?? null, input.summary,
        contentHash, input.createdBy],
    )).rows[0]?.id;
    if (!revisionId) throw new PersistenceError("REVISION_CREATE_FAILED", "Scene revision was not created");
    const rowVersion = await bumpPointer(
      client, "scene", sceneId, input.workspaceId,
      input.sceneId ? input.expectedVersion : 1, "current_revision_id", revisionId,
    );
    await emitCurrentRevisionEvent(
      client, input.workspaceId, input.projectId, "Scene", sceneId, revisionId,
      rowVersion, input.traceId ?? "m2-text-chain",
    );
    if (previousCurrentId) {
      if (await staleFromTextEntity(
        client, "scene", input.workspaceId, previousCurrentId, input.traceId ?? "m2-text-chain",
      )) {
        await enqueueStaleRecalculation(
          client, input.workspaceId, input.projectId, "SOURCE_SCENE_REPLACED",
          `scene_revision:${previousCurrentId}`,
        );
      }
    }
    return { entityId: sceneId, revisionId, revisionNo, contentHash, rowVersion };
  }

  async listSceneRevisions(
    workspaceId: string, projectId: string, episodeId: string, sceneId: string,
  ) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const parent = await client.query<QueryResultRow>(
        `SELECT row_version, current_revision_id, approved_revision_id FROM scene WHERE id = $1 AND workspace_id = $2
           AND project_id = $3 AND episode_id = $4`,
        [sceneId, workspaceId, projectId, episodeId],
      );
      if (!parent.rows[0]) throw new PersistenceError("NOT_FOUND", "Scene not found");
      const result = await client.query<QueryResultRow>(
        `SELECT id, revision_no, source_script_revision_id, location_revision_id,
                ordinal, heading, time_of_day, summary, content_hash,
                review_status, freshness_status, review_version, created_at
           FROM scene_revision WHERE scene_id = $1 AND workspace_id = $2
           ORDER BY revision_no DESC`,
        [sceneId, workspaceId],
      );
      await client.query("COMMIT");
      return { aggregate: mapAggregatePointers(parent.rows[0]!, sceneId, projectId, episodeId), items: result.rows.map((row) => ({
        id: String(row.id), revisionNo: Number(row.revision_no),
        sourceScriptRevisionId: String(row.source_script_revision_id),
        locationRevisionId: row.location_revision_id === null ? null : String(row.location_revision_id),
        ordinal: Number(row.ordinal), heading: String(row.heading),
        timeOfDay: row.time_of_day === null ? null : String(row.time_of_day),
        summary: String(row.summary), contentHash: String(row.content_hash),
        reviewStatus: String(row.review_status), freshnessStatus: String(row.freshness_status),
        reviewVersion: Number(row.review_version),
        createdAt: new Date(row.created_at as Date).toISOString(),
      })) };
    } catch (error) { await client.query("ROLLBACK"); throw error; } finally {
      client.release();
    }
  }

  async createShotScopedInTransaction(
    client: PoolClient, input: ShotRevisionInput,
  ): Promise<TextEntityCreated> {
    await lockProject(client, input.projectId, input.workspaceId);
    let shotId = input.shotId;
    let revisionNo = 1;
    let previousCurrentId: string | null = null;
    const scene = await client.query<{ episode_id: string; row_version: number } & QueryResultRow>(
      `SELECT episode_id, row_version FROM scene
        WHERE id = $1 AND project_id = $2 AND workspace_id = $3 AND archived_at IS NULL FOR UPDATE`,
      [input.sceneId, input.projectId, input.workspaceId],
    );
    if (!scene.rows[0]) throw new PersistenceError("NOT_FOUND", "Scene not found");
    if (shotId) {
      const parent = await client.query<{
        row_version: number; current_revision_id: string | null;
      } & QueryResultRow>(
        `SELECT row_version, current_revision_id FROM shot
          WHERE id = $1 AND project_id = $2 AND workspace_id = $3
            AND scene_id = $4 AND archived_at IS NULL FOR UPDATE`,
        [shotId, input.projectId, input.workspaceId, input.sceneId],
      );
      if (!parent.rows[0]) throw new PersistenceError("NOT_FOUND", "Shot not found");
      if (parent.rows[0].row_version !== input.expectedVersion) {
        throw new PersistenceError("REVISION_CONFLICT", "Shot version did not match");
      }
      previousCurrentId = parent.rows[0].current_revision_id;
      revisionNo = (await client.query<{ revision_no: number } & QueryResultRow>(
        "SELECT COALESCE(MAX(revision_no),0)::int + 1 AS revision_no FROM shot_revision WHERE shot_id = $1",
        [shotId],
      )).rows[0]?.revision_no ?? 1;
    } else if (scene.rows[0].row_version !== input.expectedVersion) {
      throw new PersistenceError("REVISION_CONFLICT", "Scene version did not match");
    }
    const source = await client.query(
      `SELECT 1 FROM scene_revision revision
         JOIN scene ON scene.id = revision.scene_id
          AND scene.project_id = revision.project_id AND scene.workspace_id = revision.workspace_id
        WHERE revision.id = $1 AND revision.scene_id = $2
          AND revision.project_id = $3 AND revision.workspace_id = $4
          AND scene.current_revision_id = revision.id AND scene.approved_revision_id = revision.id
          AND revision.review_status = 'APPROVED' AND revision.freshness_status = 'CURRENT'
        FOR SHARE OF revision`,
      [input.sourceSceneRevisionId, input.sceneId, input.projectId, input.workspaceId],
    );
    if (!source.rows[0]) {
      throw new PersistenceError("REVIEW_REQUIRED", "Shot requires the current approved scene");
    }
    if (!shotId) {
      shotId = (await client.query<{ id: string } & QueryResultRow>(
        `INSERT INTO shot (workspace_id, project_id, episode_id, scene_id)
          VALUES ($1,$2,$3,$4) RETURNING id`,
        [input.workspaceId, input.projectId, scene.rows[0].episode_id, input.sceneId],
      )).rows[0]?.id;
      if (!shotId) throw new PersistenceError("REVISION_CREATE_FAILED", "Shot was not created");
      await client.query(
        "UPDATE scene SET row_version = row_version + 1, updated_at = now() WHERE id = $1",
        [input.sceneId],
      );
    }
    const planned = input.plannedDurationMs ?? null;
    if (planned !== null && (!Number.isInteger(planned) || planned < 1000 || planned > 15000)) {
      throw new PersistenceError("VALIDATION_ERROR", "Planned duration must be 1000 to 15000 milliseconds");
    }
    if (planned !== null) {
      const column = await client.query(
        `SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema()
            AND table_name = 'shot_revision' AND column_name = 'planned_duration_ms'`,
      );
      if (!column.rows[0]) {
        throw new PersistenceError("VALIDATION_ERROR", "Planned duration needs migration 20261012000100_script_breakdown");
      }
    }
    const contentHash = canonicalInputHash({
      schema: "m2.shot.revision.v1",
      sourceSceneRevisionId: input.sourceSceneRevisionId,
      ordinal: input.ordinal, shotType: input.shotType, camera: input.camera,
      action: input.action, dialogue: input.dialogue ?? null,
      durationHint: input.durationHint ?? null, promptText: input.promptText,
      // Only a shot with a planned duration hashes it, so every hash computed before the column existed still holds.
      ...(planned === null ? {} : { plannedDurationMs: planned }),
    });
    const revisionId = (await client.query<{ id: string } & QueryResultRow>(
      planned === null
        ? `INSERT INTO shot_revision
            (workspace_id, project_id, scene_id, shot_id, revision_no, source_scene_revision_id,
             ordinal, shot_type, camera, action, dialogue, duration_hint, prompt_text, content_hash, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id`
        : `INSERT INTO shot_revision
            (workspace_id, project_id, scene_id, shot_id, revision_no, source_scene_revision_id,
             ordinal, shot_type, camera, action, dialogue, duration_hint, prompt_text, content_hash, created_by,
             planned_duration_ms)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
      [input.workspaceId, input.projectId, input.sceneId, shotId, revisionNo,
        input.sourceSceneRevisionId, input.ordinal, input.shotType, input.camera,
        input.action, input.dialogue ?? null, input.durationHint ?? null,
        input.promptText, contentHash, input.createdBy, ...(planned === null ? [] : [planned])],
    )).rows[0]?.id;
    if (!revisionId) throw new PersistenceError("REVISION_CREATE_FAILED", "Shot revision was not created");
    if (input.videoPrompt?.trim()) {
      await writeShotVideoPrompt(client, {
        revisionId, workspaceId: input.workspaceId, projectId: input.projectId, prompt: input.videoPrompt,
      });
    }
    const rowVersion = await bumpPointer(
      client, "shot", shotId, input.workspaceId,
      input.shotId ? input.expectedVersion : 1, "current_revision_id", revisionId,
    );
    await emitCurrentRevisionEvent(
      client, input.workspaceId, input.projectId, "Shot", shotId, revisionId,
      rowVersion, input.traceId ?? "m2-text-chain",
    );
    if (previousCurrentId) {
      if (await staleFromTextEntity(
        client, "shot", input.workspaceId, previousCurrentId, input.traceId ?? "m2-text-chain",
      )) {
        await enqueueStaleRecalculation(
          client, input.workspaceId, input.projectId, "SOURCE_SHOT_REPLACED",
          `shot_revision:${previousCurrentId}`,
        );
      }
    }
    return { entityId: shotId, revisionId, revisionNo, contentHash, rowVersion };
  }

  /** Fills a missing video prompt. An existing prompt, including a custom one, is returned unchanged. */
  async fillShotVideoPrompt(workspaceId: string, projectId: string, shotId: string, expectedRevisionId?: string | null): Promise<{ prompt: string; created: boolean; shotRevisionId: string }> {
    return withTransaction(this.pool, async (client) => {
      const row = (await client.query<QueryResultRow>(
        `SELECT revision.id, revision.camera, revision.action, revision.dialogue, revision.shot_type,
            source.heading, (to_jsonb(revision)->>'planned_duration_ms')::int AS planned_ms
         FROM shot
         JOIN shot_revision revision ON revision.id = shot.current_revision_id
         LEFT JOIN scene_revision source ON source.id = revision.source_scene_revision_id
         WHERE shot.id = $1 AND shot.workspace_id = $2 AND shot.project_id = $3
         FOR UPDATE OF shot`,
        [shotId, workspaceId, projectId],
      )).rows[0];
      if (!row) throw new PersistenceError("NOT_FOUND", "这一镜还没有可补齐的分镜。");
      const revisionId = String(row.id);
      if (expectedRevisionId && expectedRevisionId !== revisionId) {
        throw new PersistenceError("REVISION_CONFLICT", "这一镜已经更新，请重新读取后再补齐。没有覆盖已有提示词。");
      }
      const stored = (await client.query<QueryResultRow>(
        `SELECT prompt FROM shot_video_prompt WHERE shot_revision_id = $1`,
        [revisionId],
      )).rows[0];
      const existing = typeof stored?.prompt === "string" ? stored.prompt.trim() : "";
      if (existing) return { prompt: existing, created: false, shotRevisionId: revisionId };
      const plannedMs = row.planned_ms === null || row.planned_ms === undefined ? null : Number(row.planned_ms);
      const prompt = composeShotVideoPrompt({
        heading: String(row.heading ?? ""),
        shotType: String(row.shot_type ?? ""),
        camera: String(row.camera ?? ""),
        action: String(row.action ?? ""),
        dialogue: row.dialogue === null || row.dialogue === undefined ? null : String(row.dialogue),
        plannedSeconds: plannedMs && Number.isFinite(plannedMs) ? Math.round(plannedMs / 1000) : null,
      });
      if (!prompt) throw new PersistenceError("VALIDATION_ERROR", "这一镜还没有动作、运镜或对白，补不出视频提示词。");
      const written = await writeShotVideoPrompt(client, { revisionId, workspaceId, projectId, prompt, required: true, fill: true });
      if (written === "kept") {
        const again = (await client.query<QueryResultRow>(
          `SELECT prompt FROM shot_video_prompt WHERE shot_revision_id = $1`,
          [revisionId],
        )).rows[0];
        const kept = typeof again?.prompt === "string" ? again.prompt.trim() : "";
        if (kept) return { prompt: kept, created: false, shotRevisionId: revisionId };
      }
      return { prompt, created: written === "written", shotRevisionId: revisionId };
    });
  }

  async listShotRevisions(
    workspaceId: string, projectId: string, sceneId: string, shotId: string,
  ) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const parent = await client.query<QueryResultRow>(
        `SELECT row_version, current_revision_id, approved_revision_id, episode_id, archived_at IS NOT NULL AS archived FROM shot WHERE id = $1 AND workspace_id = $2
          AND project_id = $3 AND scene_id = $4`,
        [shotId, workspaceId, projectId, sceneId],
      );
      if (!parent.rows[0]) throw new PersistenceError("NOT_FOUND", "Shot not found");
      const result = await client.query<QueryResultRow>(
        // planned_duration_ms is read through to_jsonb so this also works before the breakdown migration (null then).
        `SELECT id, revision_no, source_scene_revision_id, ordinal, shot_type, camera,
                action, dialogue, duration_hint, prompt_text, content_hash, review_status,
                freshness_status, review_version, created_at,
                (to_jsonb(shot_revision) ->> 'planned_duration_ms')::int AS planned_duration_ms
           FROM shot_revision WHERE shot_id = $1 AND workspace_id = $2
           ORDER BY revision_no DESC`,
        [shotId, workspaceId],
      );
      await client.query("COMMIT");
      return { aggregate: { ...mapAggregatePointers(parent.rows[0]!, shotId, projectId, String(parent.rows[0]!.episode_id), sceneId),
        archived: parent.rows[0]!.archived === true }, items: result.rows.map((row) => ({
        id: String(row.id), revisionNo: Number(row.revision_no),
        sourceSceneRevisionId: String(row.source_scene_revision_id),
        ordinal: Number(row.ordinal), shotType: String(row.shot_type),
        camera: String(row.camera), action: String(row.action),
        dialogue: row.dialogue === null ? null : String(row.dialogue),
        durationHint: row.duration_hint === null ? null : String(row.duration_hint),
        plannedDurationMs: row.planned_duration_ms === null ? null : Number(row.planned_duration_ms),
        promptText: String(row.prompt_text), contentHash: String(row.content_hash),
        reviewStatus: String(row.review_status), freshnessStatus: String(row.freshness_status),
        reviewVersion: Number(row.review_version),
        createdAt: new Date(row.created_at as Date).toISOString(),
      })) };
    } catch (error) { await client.query("ROLLBACK"); throw error; } finally {
      client.release();
    }
  }

  async reviewSceneShotInTransaction(
    client: PoolClient,
    input: {
      kind: "scene" | "shot"; workspaceId: string; projectId: string;
      episodeId: string; sceneId: string; shotId?: string; revisionId: string;
      expectedVersion: number; expectedReviewVersion: number; to: ReviewStatus;
      reviewedBy: string; reviewNote?: string | null; traceId?: string;
    },
  ): Promise<ReviewTransitioned> {
    const parentId = input.kind === "scene" ? input.sceneId : input.shotId;
    if (!parentId) throw new PersistenceError("NOT_FOUND", "Shot not found");
    const routeScope = await client.query(
      input.kind === "scene"
        ? `SELECT 1 FROM scene WHERE id = $1 AND workspace_id = $2
            AND project_id = $3 AND episode_id = $4 AND archived_at IS NULL`
        : `SELECT 1 FROM shot WHERE id = $1 AND workspace_id = $2
            AND project_id = $3 AND episode_id = $4 AND scene_id = $5 AND archived_at IS NULL`,
      input.kind === "scene"
        ? [parentId, input.workspaceId, input.projectId, input.episodeId]
        : [parentId, input.workspaceId, input.projectId, input.episodeId, input.sceneId],
    );
    if (!routeScope.rows[0]) throw new PersistenceError("NOT_FOUND", "Revision not found in route scope");
    const owned = await client.query(
      `SELECT 1 FROM ${input.kind}_revision
        WHERE id = $1 AND ${input.kind}_id = $2 AND project_id = $3 AND workspace_id = $4`,
      [input.revisionId, parentId, input.projectId, input.workspaceId],
    );
    if (!owned.rows[0]) throw new PersistenceError("NOT_FOUND", "Revision not found in route scope");
    if (input.to !== "APPROVED") {
      return this.transitionReviewInTransaction(client, {
        table: `${input.kind}_revision`, workspaceId: input.workspaceId,
        revisionId: input.revisionId, expectedVersion: input.expectedVersion,
        expectedReviewVersion: input.expectedReviewVersion, to: input.to,
        reviewedBy: input.to === "REJECTED" ? input.reviewedBy : undefined,
        reviewNote: input.reviewNote, traceId: input.traceId,
      });
    }
    await lockCurrentRevision(client, {
      parentTable: input.kind, revisionTable: `${input.kind}_revision`,
      parentId, revisionId: input.revisionId, workspaceId: input.workspaceId,
      expectedVersion: input.expectedVersion,
    });
    if (input.kind === "scene") {
      const gate = await client.query<{ ok: boolean } & QueryResultRow>(
        `SELECT (
          m2_script_source_is_usable(r.workspace_id, r.project_id, 'scene_revision', r.id, r.source_script_revision_id)
          AND (r.location_revision_id IS NULL OR
            (location.current_revision_id = r.location_revision_id
             AND location.approved_revision_id = r.location_revision_id
             AND location_revision.review_status = 'APPROVED'
             AND location_revision.freshness_status = 'CURRENT'))
        ) AS ok FROM scene_revision r
          LEFT JOIN location_revision ON location_revision.id = r.location_revision_id
          LEFT JOIN location ON location.id = location_revision.location_id
         WHERE r.id = $1 AND r.scene_id = $2 AND r.workspace_id = $3`,
        [input.revisionId, parentId, input.workspaceId],
      );
      if (gate.rows[0]?.ok !== true) {
        throw new PersistenceError("REVIEW_REQUIRED", "Scene source must remain approved and fresh");
      }
    } else {
      const gate = await client.query<{ ok: boolean } & QueryResultRow>(
        `SELECT (scene.current_revision_id = r.source_scene_revision_id
          AND scene.approved_revision_id = r.source_scene_revision_id
          AND scene_revision.review_status = 'APPROVED'
          AND scene_revision.freshness_status = 'CURRENT'
          AND r.freshness_status = 'CURRENT') AS ok
         FROM shot_revision r
          JOIN scene ON scene.id = r.scene_id AND scene.workspace_id = r.workspace_id
          JOIN scene_revision ON scene_revision.id = r.source_scene_revision_id
         WHERE r.id = $1 AND r.shot_id = $2 AND r.workspace_id = $3`,
        [input.revisionId, parentId, input.workspaceId],
      );
      if (gate.rows[0]?.ok !== true) {
        throw new PersistenceError("REVIEW_REQUIRED", "Shot source must remain approved and fresh");
      }
      const invalid = await client.query(
        `SELECT 1 FROM script_revision_consumer_source edge
          WHERE edge.workspace_id = $1 AND edge.consumer_type = 'shot_revision'
            AND edge.consumer_revision_id = $2
            AND m2_script_source_is_usable(edge.workspace_id, edge.project_id,
              edge.consumer_type, edge.consumer_revision_id, edge.script_revision_id) IS NOT TRUE
          LIMIT 1`,
        [input.workspaceId, input.revisionId],
      );
      if (invalid.rows[0]) {
        throw new PersistenceError("REVIEW_REQUIRED", "Shot script inputs are no longer usable");
      }
      const invalidCharacters = await client.query(
        `SELECT 1 FROM shot_character_reference refs
          JOIN character_revision revision ON revision.id = refs.character_revision_id
          JOIN character ON character.id = revision.character_id
          WHERE refs.shot_revision_id = $1 AND refs.workspace_id = $2
            AND (character.current_revision_id IS DISTINCT FROM revision.id
              OR character.approved_revision_id IS DISTINCT FROM revision.id
              OR revision.review_status <> 'APPROVED' OR revision.freshness_status <> 'CURRENT')
          LIMIT 1 FOR SHARE OF revision, character`,
        [input.revisionId, input.workspaceId],
      );
      if (invalidCharacters.rows[0]) {
        throw new PersistenceError("REVIEW_REQUIRED", "Shot character references are no longer usable");
      }
    }
    await finishApproval(client, {
      workspaceId: input.workspaceId, parentId, revisionId: input.revisionId,
      expectedVersion: input.expectedVersion, expectedReviewVersion: input.expectedReviewVersion,
      reviewedBy: input.reviewedBy, reviewNote: input.reviewNote, traceId: input.traceId,
    }, input.kind, `${input.kind}_revision`);
    return { reviewVersion: input.expectedReviewVersion + 1, rowVersion: input.expectedVersion + 1 };
  }

  /**
   * Archives exactly these scenes and shots of one episode, each only at the given row version, inside the caller's
   * transaction (the caller holds the project lock). Nothing is deleted: every revision stays readable. Archiving
   * works like replacing a revision by nothing: shots, assets and composites that depend on an archived revision are
   * marked STALE through the existing propagation, so they cannot be reused as current.
   */
  async archiveSceneSetInTransaction(client: PoolClient, input: {
    workspaceId: string; projectId: string; episodeId: string;
    scenes: ReadonlyArray<{ sceneId: string; rowVersion: number }>;
    shots: ReadonlyArray<{ shotId: string; rowVersion: number }>;
    traceId: string;
  }): Promise<void> {
    const archive = async (table: "scene" | "shot", id: string, rowVersion: number) => {
      const scope = table === "scene"
        ? "episode_id = $4"
        : "scene_id IN (SELECT id FROM scene WHERE episode_id = $4 AND workspace_id = $2)";
      const result = await client.query<{ current_revision_id: string | null } & QueryResultRow>(
        `UPDATE ${table} SET archived_at = now(), row_version = row_version + 1, updated_at = now()
          WHERE id = $1 AND workspace_id = $2 AND project_id = $3 AND ${scope}
            AND row_version = $5 AND archived_at IS NULL
          RETURNING current_revision_id`,
        [id, input.workspaceId, input.projectId, input.episodeId, rowVersion],
      );
      if (!result.rows[0]) throw new PersistenceError("REVISION_CONFLICT", `${table} changed before it was archived`);
      await client.query(
        `INSERT INTO domain_event
          (workspace_id, project_id, aggregate_type, aggregate_id, event_type, payload_json, trace_id)
         VALUES ($1, $2, $3, $4, 'aggregate.archived', $5::jsonb, $6)`,
        [input.workspaceId, input.projectId, table === "scene" ? "Scene" : "Shot", id,
          JSON.stringify({ rowVersion: rowVersion + 1, currentRevisionId: result.rows[0].current_revision_id }), input.traceId],
      );
      const revisionId = result.rows[0].current_revision_id;
      if (revisionId && await staleFromTextEntity(client, table, input.workspaceId, revisionId, input.traceId)) {
        await enqueueStaleRecalculation(client, input.workspaceId, input.projectId,
          table === "scene" ? "SOURCE_SCENE_REPLACED" : "SOURCE_SHOT_REPLACED", `${table}_revision:${revisionId}`);
      }
    };
    for (const shot of input.shots) await archive("shot", shot.shotId, shot.rowVersion);
    for (const scene of input.scenes) await archive("scene", scene.sceneId, scene.rowVersion);
  }

  async archiveShotInTransaction(client: PoolClient, input: {
    workspaceId: string; projectId: string; episodeId: string; sceneId: string;
    shotId: string; rowVersion: number; traceId: string;
  }): Promise<{ shotId: string; archived: true }> {
    await lockProject(client, input.projectId, input.workspaceId);
    const scoped = await client.query(`SELECT 1 FROM shot
      WHERE id = $1 AND workspace_id = $2 AND project_id = $3 AND episode_id = $4 AND scene_id = $5`,
    [input.shotId, input.workspaceId, input.projectId, input.episodeId, input.sceneId]);
    if (!scoped.rows[0]) throw new PersistenceError("NOT_FOUND", "Shot not found in route scope");
    const active = await client.query(`SELECT 1 FROM generation_job job
      JOIN shot_revision revision ON revision.id = job.source_shot_revision_id
      WHERE job.workspace_id = $1 AND job.project_id = $2 AND revision.shot_id = $3
        AND job.state IN ('PENDING', 'QUEUED', 'RUNNING', 'WAITING_EXTERNAL') LIMIT 1`,
    [input.workspaceId, input.projectId, input.shotId]);
    if (active.rows[0]) throw new PersistenceError("JOB_INVALID_TRANSITION", "该分镜还有未完成的生成任务，请先查看任务状态。");
    await this.archiveSceneSetInTransaction(client, { ...input, shots: [input], scenes: [] });
    return { shotId: input.shotId, archived: true };
  }

  /** Character references of a fresh shot draft; the provenance triggers require current, fresh character revisions. */
  async addShotCharacterReferencesInTransaction(client: PoolClient, input: {
    workspaceId: string; projectId: string; shotRevisionId: string; characterRevisionIds: readonly string[]; role: string;
  }): Promise<void> {
    for (const characterRevisionId of [...new Set(input.characterRevisionIds)]) {
      await client.query(
        `INSERT INTO shot_character_reference (workspace_id, project_id, shot_revision_id, character_revision_id, role)
         VALUES ($1, $2, $3, $4, $5)`,
        [input.workspaceId, input.projectId, input.shotRevisionId, characterRevisionId, input.role],
      );
    }
  }

  async bindScriptSourceDependencies(
    input: ScriptDependencyBinding,
  ): Promise<{ rowVersion: number }> {
    validateScriptDependencyBinding(input);
    return withTransaction(this.pool, async (client) => {
      const parentTable = input.consumerType.replace("_revision", "") as
        "scene" | "shot" | "character" | "location";
      const located = await client.query(
        `SELECT id FROM ${input.consumerType} WHERE id = $1 AND workspace_id = $2 AND project_id = $3 AND ${parentTable}_id = $4`,
        [input.revisionId, input.workspaceId, input.projectId, input.parentId],
      );
      if (!located.rows[0])
        throw new PersistenceError(
          "INVALID_SOURCE_REFERENCE",
          "Script consumer does not belong to this project and parent",
        );
      await lockProject(client, input.projectId, input.workspaceId);
      // Match the source -> consumer lock order enforced by provenance insertion triggers.
      const source = await client.query(
        `SELECT episode.id FROM episode JOIN script_revision source
           ON source.episode_id = episode.id AND source.workspace_id = episode.workspace_id
          WHERE source.id = $1 AND source.workspace_id = $2 AND source.project_id = $3
            AND episode.current_script_revision_id = source.id AND source.freshness_status = 'CURRENT'
          FOR SHARE OF episode, source`,
        [input.sourceScriptRevisionId, input.workspaceId, input.projectId],
      );
      if (!source.rows[0])
        throw new PersistenceError("INVALID_SOURCE_REFERENCE", "Script source is not current");
      await lockCurrentRevision(client, {
        parentTable,
        revisionTable: input.consumerType,
        parentId: input.parentId,
        revisionId: input.revisionId,
        workspaceId: input.workspaceId,
        expectedVersion: input.expectedVersion,
      });
      const owned = await client.query(
        `SELECT id FROM ${input.consumerType} WHERE id = $1 AND workspace_id = $2 AND project_id = $3
           AND review_status = 'DRAFT' AND freshness_status = 'CURRENT'`,
        [input.revisionId, input.workspaceId, input.projectId],
      );
      if (!owned.rows[0])
        throw new PersistenceError(
          "INVALID_SOURCE_REFERENCE",
          "Only a fresh draft can bind script inputs",
        );
      await insertScriptDependencies(client, input);
      const rowVersion = await bumpPointer(
        client,
        parentTable,
        input.parentId,
        input.workspaceId,
        input.expectedVersion,
        "current_revision_id",
        input.revisionId,
      );
      await client.query(
        `INSERT INTO domain_event
          (workspace_id, project_id, aggregate_type, aggregate_id, event_type, payload_json, trace_id)
         VALUES ($1, $2, $3, $4, 'revision.script_dependencies_bound', $5::jsonb, $6)`,
        [
          input.workspaceId,
          input.projectId,
          input.consumerType,
          input.revisionId,
          JSON.stringify({
            revisionId: input.revisionId,
            sourceScriptRevisionId: input.sourceScriptRevisionId,
            sourcePaths: input.sourcePaths,
            rowVersion,
          }),
          input.traceId ?? "m2-text-chain",
        ],
      );
      return { rowVersion };
    });
  }

  async createStoryRevision(input: {
    workspaceId: string;
    projectId: string;
    content: unknown;
    createdBy: string;
    expectedVersion: number;
    traceId?: string;
  }): Promise<RevisionCreated> {
    return withTransaction(this.pool, (client) => this.createStoryRevisionInTransaction(client, input));
  }

  async createStoryRevisionInTransaction(
    client: PoolClient,
    input: {
      workspaceId: string;
      projectId: string;
      content: unknown;
      createdBy: string;
      expectedVersion: number;
      traceId?: string;
    },
  ): Promise<RevisionCreated> {
    const contentHash = canonicalInputHash(input.content);
    await lockAggregateForRevision(
      client,
      "project",
      input.projectId,
      input.workspaceId,
      input.expectedVersion,
    );
    const previousCurrent = await client.query<
      { current_story_revision_id: string | null } & QueryResultRow
    >("SELECT current_story_revision_id FROM project WHERE id = $1 AND workspace_id = $2", [
      input.projectId,
      input.workspaceId,
    ]);
    const previousCurrentId = previousCurrent.rows[0]?.current_story_revision_id ?? null;
    const next = await client.query<{ revision_no: number } & QueryResultRow>(
      `SELECT COALESCE(MAX(revision_no), 0)::int + 1 AS revision_no
         FROM story_revision WHERE project_id = $1 AND workspace_id = $2`,
      [input.projectId, input.workspaceId],
    );
    const revisionNo = next.rows[0]?.revision_no ?? 1;
    const inserted = await client.query<{ id: string } & QueryResultRow>(
      `INSERT INTO story_revision
        (workspace_id, project_id, revision_no, content_json, content_hash, created_by)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6)
       RETURNING id`,
      [
        input.workspaceId,
        input.projectId,
        revisionNo,
        JSON.stringify(input.content),
        contentHash,
        input.createdBy,
      ],
    );
    const revisionId = inserted.rows[0]?.id;
    if (!revisionId) {
      throw new PersistenceError("REVISION_CREATE_FAILED", "Story revision was not created");
    }
    const rowVersion = await bumpPointer(
      client,
      "project",
      input.projectId,
      input.workspaceId,
      input.expectedVersion,
      "current_story_revision_id",
      revisionId,
    );
    const traceId = input.traceId ?? "m2-text-chain";
    await emitCurrentRevisionEvent(
      client,
      input.workspaceId,
      input.projectId,
      "Project",
      input.projectId,
      revisionId,
      rowVersion,
      traceId,
    );
    // In expanded works, a pending outline or setting revision cannot invalidate the confirmed plan.
    if (previousCurrentId && previousCurrentId !== revisionId && (await shortSequelEpisodesIn(client, input)).length === 0) {
      if (await staleFromStory(client, input.workspaceId, previousCurrentId, traceId)) {
        await enqueueStaleRecalculation(
          client,
          input.workspaceId,
          input.projectId,
          "SOURCE_STORY_REPLACED",
          `story_revision:${previousCurrentId}`,
        );
      }
    }
    return { revisionId, revisionNo, contentHash, rowVersion };
  }

  async listStoryRevisions(
    workspaceId: string,
    projectId: string,
    cursor?: string,
    limit = 20,
  ): Promise<StoryRevisionPage> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new PersistenceError("VALIDATION_ERROR", "Story revision page size is invalid");
    }
    let cursorRevisionNo: number | null = null;
    if (cursor !== undefined) {
      if (!/^[1-9][0-9]*$/.test(cursor)) {
        throw new PersistenceError("VALIDATION_ERROR", "Story revision cursor is invalid");
      }
      cursorRevisionNo = Number(cursor);
      if (!Number.isSafeInteger(cursorRevisionNo) || cursorRevisionNo > 2_147_483_647) {
        throw new PersistenceError("VALIDATION_ERROR", "Story revision cursor is invalid");
      }
    }

    const client = await this.pool.connect();
    try {
      const params: unknown[] = [workspaceId, projectId, limit + 1];
      let cursorSql = "";
      if (cursorRevisionNo !== null) {
        params.push(cursorRevisionNo);
        cursorSql = "AND revision_no < $4";
      }
      const result = await client.query<QueryResultRow>(
        `SELECT id, project_id, revision_no, content_json, content_hash,
                review_status, freshness_status, stale_reason, stale_from_ref,
                review_version, reviewed_by, reviewed_at, review_note,
                created_by, created_at
           FROM story_revision
          WHERE workspace_id = $1 AND project_id = $2 ${cursorSql}
          ORDER BY revision_no DESC
          LIMIT $3`,
        params,
      );
      const items = result.rows.slice(0, limit).map((row) => ({
        id: String(row.id),
        projectId: String(row.project_id),
        revisionNo: Number(row.revision_no),
        content: row.content_json,
        contentHash: String(row.content_hash),
        reviewStatus: String(row.review_status),
        freshnessStatus: String(row.freshness_status),
        staleReason: row.stale_reason === null ? null : String(row.stale_reason),
        staleFromRef: row.stale_from_ref === null ? null : String(row.stale_from_ref),
        reviewVersion: Number(row.review_version),
        reviewedBy: row.reviewed_by === null ? null : String(row.reviewed_by),
        reviewedAt: row.reviewed_at === null ? null : new Date(row.reviewed_at as Date | string).toISOString(),
        reviewNote: row.review_note === null ? null : String(row.review_note),
        createdBy: String(row.created_by),
        createdAt: new Date(row.created_at as Date | string).toISOString(),
      }));
      const last = items.at(-1);
      return {
        items,
        nextCursor: result.rows.length > limit && last ? String(last.revisionNo) : null,
      };
    } finally {
      client.release();
    }
  }

  async requireEpisode(
    workspaceId: string,
    projectId: string | undefined,
    episodeId: string,
  ): Promise<{ id: string; projectId: string; rowVersion: number }> {
    const client = await this.pool.connect();
    try {
      const params: unknown[] = [workspaceId, episodeId];
      let projectSql = "";
      if (projectId) {
        params.push(projectId);
        projectSql = "AND project_id = $3";
      }
      const result = await client.query<
        { id: string; project_id: string; row_version: number } & QueryResultRow
      >(
        `SELECT id, project_id, row_version
           FROM episode
          WHERE workspace_id = $1 AND id = $2 ${projectSql}
            AND EXISTS (SELECT 1 FROM project p WHERE p.id=episode.project_id AND p.workspace_id=episode.workspace_id
              AND p.archived_at IS NULL AND p.status='ACTIVE')`,
        params,
      );
      const row = result.rows[0];
      if (!row) throw new PersistenceError("NOT_FOUND", "Episode not found");
      return { id: row.id, projectId: row.project_id, rowVersion: row.row_version };
    } finally {
      client.release();
    }
  }

  async listEpisodes(workspaceId: string, projectId: string): Promise<EpisodeSummary[]> {
    const client = await this.pool.connect();
    try {
      const result = await client.query<QueryResultRow>(
        `SELECT e.id, e.project_id, e.episode_no, e.title, e.row_version,
                e.current_script_revision_id, e.approved_script_revision_id,
                sr.review_status AS current_script_review_status,
                sr.freshness_status AS current_script_freshness_status
           FROM episode e
           LEFT JOIN script_revision sr
             ON sr.id = e.current_script_revision_id
            AND sr.workspace_id = e.workspace_id
          WHERE e.workspace_id = $1 AND e.project_id = $2
            AND EXISTS (SELECT 1 FROM project p WHERE p.id=e.project_id AND p.workspace_id=e.workspace_id
              AND p.archived_at IS NULL AND p.status='ACTIVE')
          ORDER BY e.episode_no`,
        [workspaceId, projectId],
      );
      return result.rows.map((row) => ({
        id: String(row.id),
        projectId: String(row.project_id),
        episodeNo: Number(row.episode_no),
        title: String(row.title),
        rowVersion: Number(row.row_version),
        currentScriptRevisionId:
          row.current_script_revision_id === null ? null : String(row.current_script_revision_id),
        approvedScriptRevisionId:
          row.approved_script_revision_id === null ? null : String(row.approved_script_revision_id),
        currentScriptReviewStatus:
          row.current_script_review_status === null ? null : String(row.current_script_review_status),
        currentScriptFreshnessStatus:
          row.current_script_freshness_status === null ? null : String(row.current_script_freshness_status),
      }));
    } finally {
      client.release();
    }
  }

  async transitionReview(input: ReviewTransition): Promise<ReviewTransitioned> {
    return withTransaction(this.pool, (client) => this.transitionReviewInTransaction(client, input));
  }

  async transitionReviewInTransaction(
    client: PoolClient,
    input: ReviewTransition,
  ): Promise<ReviewTransitioned> {
    if (input.to === "APPROVED") {
      throw new PersistenceError(
        "REVIEW_GATE_REQUIRED",
        "Approval must use the aggregate-specific review gate",
      );
    }
    const parentId = await lockParentForReview(client, input);
    if (input.table === "script_revision" && input.to === "IN_REVIEW") {
      const result = await client.query<{ project_id: string; source_story_revision_id: string; content_json: unknown }>(
        "SELECT project_id, source_story_revision_id, content_json FROM script_revision WHERE id = $1 AND workspace_id = $2",
        [input.revisionId, input.workspaceId]);
      const revision = result.rows[0]!;
      await assertWorkbenchScript(client, { workspaceId: input.workspaceId, projectId: revision.project_id, episodeId: parentId,
        sourceStoryRevisionId: revision.source_story_revision_id, content: revision.content_json }, "submit");
    }
    const reviewVersion = await applyReview(client, input);
    const rowVersion = await bumpReviewParentVersion(client, input, parentId);
    return { reviewVersion, rowVersion };
  }

  async approveStory(input: {
    workspaceId: string;
    projectId: string;
    revisionId: string;
    expectedVersion: number;
    expectedReviewVersion: number;
    reviewedBy: string;
    reviewNote?: string | null;
    traceId?: string;
  }): Promise<void> {
    await withTransaction(this.pool, async (client) => {
      await this.approveStoryInTransaction(client, input);
    });
  }

  async approveStoryInTransaction(
    client: PoolClient,
    input: {
      workspaceId: string;
      projectId: string;
      revisionId: string;
      expectedVersion: number;
      expectedReviewVersion: number;
      reviewedBy: string;
      reviewNote?: string | null;
      traceId?: string;
    },
  ): Promise<ReviewTransitioned> {
    await lockProject(client, input.projectId, input.workspaceId);
    const project = await client.query<
      {
        version: number;
        current_story_revision_id: string | null;
        approved_story_revision_id: string | null;
      } & QueryResultRow
    >(
      `SELECT version, current_story_revision_id, approved_story_revision_id
         FROM project WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
      [input.projectId, input.workspaceId],
    );
    const projectRow = project.rows[0];
    if (!projectRow) throw new PersistenceError("NOT_FOUND", "Project not found");
    if (projectRow.version !== input.expectedVersion) {
      throw new PersistenceError("REVISION_CONFLICT", "Aggregate version did not match");
    }
    if (projectRow.current_story_revision_id !== input.revisionId) {
      throw new PersistenceError(
        "REVISION_CONFLICT",
        "Only the current story revision can be approved",
      );
    }

    await assertWorkbenchStoryApproval(client, input.workspaceId, input.projectId, input.revisionId);

    const reviewVersion = await applyReview(client, {
      table: "story_revision",
      revisionId: input.revisionId,
      workspaceId: input.workspaceId,
      expectedVersion: input.expectedVersion,
      expectedReviewVersion: input.expectedReviewVersion,
      to: "APPROVED",
      reviewedBy: input.reviewedBy,
      reviewNote: input.reviewNote ?? null,
      traceId: input.traceId,
    });
    const rowVersion = await bumpPointer(
      client,
      "project",
      input.projectId,
      input.workspaceId,
      input.expectedVersion,
      "approved_story_revision_id",
      input.revisionId,
    );
    await ensureEpisodes(client, input.workspaceId, input.projectId);
    const traceId = input.traceId ?? "m2-text-chain";
    for (const { storyRevisionId, episodes } of await affectedSequelStoryPlans(client, input, input.revisionId)) {
      if (await staleFromStory(client, input.workspaceId, storyRevisionId, traceId, episodes)) {
        await enqueueStaleRecalculation(client, input.workspaceId, input.projectId, encodeStoryStaleReason(episodes), `story_revision:${storyRevisionId}`);
      }
    }
    await staleShortSequelDraftsIn(client, input, { storyRevisionId: input.revisionId });
    return { reviewVersion, rowVersion };
  }

  async requireStoryRevisionInTransaction(
    client: PoolClient,
    workspaceId: string,
    revisionId: string,
  ): Promise<{ id: string; projectId: string; reviewVersion: number }> {
    const result = await client.query<
      { id: string; project_id: string; review_version: number } & QueryResultRow
    >(
      `SELECT id, project_id, review_version
         FROM story_revision
        WHERE workspace_id = $1 AND id = $2`,
      [workspaceId, revisionId],
    );
    const row = result.rows[0];
    if (!row) throw new PersistenceError("NOT_FOUND", "Story revision not found");
    return {
      id: row.id,
      projectId: row.project_id,
      reviewVersion: row.review_version,
    };
  }

  async continueStaleRecalculation(): Promise<boolean> {
    return withTransaction(this.pool, async (client) => {
      // Match service lock order: project, continuation, then affected revisions.
      // Skip a busy project so multiple workers can make independent progress.
      const project = await client.query<{ id: string; workspace_id: string } & QueryResultRow>(
        `SELECT p.id, p.workspace_id
           FROM project p
          WHERE EXISTS (
            SELECT 1 FROM stale_recalculation work
             WHERE work.project_id = p.id AND work.workspace_id = p.workspace_id
               AND work.status IN ('PENDING', 'RUNNING')
          )
          ORDER BY (
            SELECT MIN(work.created_at) FROM stale_recalculation work
             WHERE work.project_id = p.id AND work.workspace_id = p.workspace_id
               AND work.status IN ('PENDING', 'RUNNING')
          ), p.id
          LIMIT 1 FOR UPDATE OF p SKIP LOCKED`,
      );
      const scope = project.rows[0];
      if (!scope) return false;
      const task = await client.query<{ id: string; stale_from_ref: string; reason: string } & QueryResultRow>(
        `SELECT id, stale_from_ref, reason FROM stale_recalculation
          WHERE project_id = $1 AND workspace_id = $2 AND status IN ('PENDING', 'RUNNING')
          ORDER BY created_at, id LIMIT 1 FOR UPDATE`,
        [scope.id, scope.workspace_id],
      );
      const work = task.rows[0];
      if (!work) return false;
      const root = parseStaleRoot(work.stale_from_ref);
      const owned = await client.query(
        `SELECT id FROM ${root.table} WHERE id = $1 AND project_id = $2 AND workspace_id = $3`,
        [root.id, scope.id, scope.workspace_id],
      );
      if (!owned.rows[0])
        throw new PersistenceError("NOT_FOUND", "Stale propagation root not found");
      const traceId = `stale-recalculation:${work.id}`;
      const hasMore =
        root.table === "story_revision"
          ? await staleFromStory(client, scope.workspace_id, root.id, traceId, storyStaleEpisodes(work.reason))
          : root.table === "script_revision"
            ? await staleFromScript(client, scope.workspace_id, root.id, traceId)
            : await staleFromTextEntity(
              client, root.table.replace("_revision", "") as StaleEntityKind,
              scope.workspace_id, root.id, traceId,
            );
      await client.query(
        `UPDATE stale_recalculation SET status = $2, updated_at = now() WHERE id = $1`,
        [work.id, hasMore ? "PENDING" : "DONE"],
      );
      return true;
    });
  }

  async assertProductionEpisodes(workspaceId: string, projectId: string): Promise<void> {
    const client = await this.pool.connect();
    try {
      const { episodeCount, writingMode } = await projectEpisodePlanIn(client, workspaceId, projectId);
      if (writingMode === "series") throw new PersistenceError("SERIES_MEDIA_NOT_ENABLED", "Media production is not enabled for series works");
      const rows = await client.query<{ episode_no: number } & QueryResultRow>(
        `SELECT episode_no FROM episode WHERE workspace_id = $1 AND project_id = $2`,
        [workspaceId, projectId],
      );
      assertProductionEpisodeSet(rows.rows.map((row) => row.episode_no), episodeCount);
    } finally {
      client.release();
    }
  }

  async createScriptRevision(input: {
    workspaceId: string;
    projectId: string;
    episodeId: string;
    sourceStoryRevisionId: string;
    content: unknown;
    createdBy: string;
    expectedVersion: number;
    traceId?: string;
  }): Promise<RevisionCreated> {
    return withTransaction(this.pool, (client) => this.createScriptRevisionInTransaction(client, input));
  }

  async createScriptRevisionInTransaction(
    client: PoolClient,
    input: {
      workspaceId: string;
      projectId: string;
      episodeId: string;
      sourceStoryRevisionId: string;
      content: unknown;
      createdBy: string;
      expectedVersion: number;
      traceId?: string;
    },
  ): Promise<RevisionCreated> {
    const contentHash = canonicalInputHash(input.content);
    await lockAggregateForRevision(
      client,
      "episode",
      input.episodeId,
      input.workspaceId,
      input.expectedVersion,
    );
    const currentScript = await client.query<
      { current_script_revision_id: string | null } & QueryResultRow
    >("SELECT current_script_revision_id FROM episode WHERE id = $1 AND workspace_id = $2", [
      input.episodeId,
      input.workspaceId,
    ]);
    const currentScriptId = currentScript.rows[0]?.current_script_revision_id;
    if (currentScriptId) {
      await client.query(
        "SELECT id FROM script_revision WHERE id = $1 AND workspace_id = $2 FOR UPDATE",
        [currentScriptId, input.workspaceId],
      );
    }

    const source = await client.query<
      {
        current_script_revision_id: string | null;
        current_story_revision_id: string | null;
        approved_story_revision_id: string | null;
        review_status: string;
        freshness_status: string;
      } & QueryResultRow
    >(
      `SELECT e.current_script_revision_id,
              p.current_story_revision_id,
              p.approved_story_revision_id,
              sr.review_status,
              sr.freshness_status
         FROM episode e
         JOIN project p
           ON p.id = e.project_id
          AND p.workspace_id = e.workspace_id
         JOIN story_revision sr
           ON sr.id = $4
          AND sr.project_id = e.project_id
          AND sr.workspace_id = e.workspace_id
        WHERE e.id = $1 AND e.workspace_id = $2 AND e.project_id = $3`,
      [input.episodeId, input.workspaceId, input.projectId, input.sourceStoryRevisionId],
    );
    const sourceRow = source.rows[0];
    if (!sourceRow) {
      throw new PersistenceError("NOT_FOUND", "Episode or source story revision not found");
    }
    if (
      sourceRow.current_story_revision_id !== input.sourceStoryRevisionId ||
      sourceRow.approved_story_revision_id !== input.sourceStoryRevisionId ||
      sourceRow.review_status !== "APPROVED" ||
      sourceRow.freshness_status !== "CURRENT"
    ) {
      throw new PersistenceError(
        "REVIEW_REQUIRED",
        "Scripts require the current approved story revision",
      );
    }

    await assertWorkbenchScript(client, input);
    const previousCurrentId = sourceRow.current_script_revision_id;
    const next = await client.query<{ revision_no: number } & QueryResultRow>(
      "SELECT COALESCE(MAX(revision_no), 0)::int + 1 AS revision_no FROM script_revision WHERE episode_id = $1",
      [input.episodeId],
    );
    const revisionNo = next.rows[0]?.revision_no ?? 1;
    const inserted = await client.query<{ id: string } & QueryResultRow>(
      `INSERT INTO script_revision
        (workspace_id, project_id, episode_id, revision_no, source_story_revision_id, content_json, content_hash, created_by)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)
       RETURNING id`,
      [
        input.workspaceId,
        input.projectId,
        input.episodeId,
        revisionNo,
        input.sourceStoryRevisionId,
        JSON.stringify(input.content),
        contentHash,
        input.createdBy,
      ],
    );
    const revisionId = inserted.rows[0]?.id;
    if (!revisionId) {
      throw new PersistenceError("REVISION_CREATE_FAILED", "Script revision was not created");
    }

    if (previousCurrentId) {
      await client.query(
        `INSERT INTO script_revision_replacement
          (workspace_id, project_id, episode_id, previous_script_revision_id, new_script_revision_id)
         VALUES ($1, $2, $3, $4, $5)`,
        [input.workspaceId, input.projectId, input.episodeId, previousCurrentId, revisionId],
      );
    }

    const rowVersion = await bumpPointer(
      client,
      "episode",
      input.episodeId,
      input.workspaceId,
      input.expectedVersion,
      "current_script_revision_id",
      revisionId,
    );
    const traceId = input.traceId ?? "m2-text-chain";
    await emitCurrentRevisionEvent(
      client,
      input.workspaceId,
      input.projectId,
      "Episode",
      input.episodeId,
      revisionId,
      rowVersion,
      traceId,
    );
    if (previousCurrentId && previousCurrentId !== revisionId) {
      const dependentIds = await invalidateWorkbenchDependents(client, input.workspaceId, input.projectId, previousCurrentId);
      for (const dependentId of dependentIds) {
        if (await staleFromScript(client, input.workspaceId, dependentId, traceId)) {
          await enqueueStaleRecalculation(client, input.workspaceId, input.projectId, "SOURCE_SCRIPT_REPLACED", `script_revision:${dependentId}`);
        }
      }
      if (await staleFromScript(client, input.workspaceId, previousCurrentId, traceId)) {
        await enqueueStaleRecalculation(
          client,
          input.workspaceId,
          input.projectId,
          "SOURCE_SCRIPT_REPLACED",
          `script_revision:${previousCurrentId}`,
        );
      }
    }
    return { revisionId, revisionNo, contentHash, rowVersion };
  }

  async requireScriptRevision(
    workspaceId: string,
    revisionId: string,
  ): Promise<{ id: string; projectId: string; episodeId: string; reviewVersion: number }> {
    const client = await this.pool.connect();
    try {
      return await this.requireScriptRevisionInTransaction(client, workspaceId, revisionId);
    } finally {
      client.release();
    }
  }

  async requireScriptRevisionInTransaction(
    client: PoolClient,
    workspaceId: string,
    revisionId: string,
  ): Promise<{ id: string; projectId: string; episodeId: string; reviewVersion: number }> {
    const result = await client.query<
      { id: string; project_id: string; episode_id: string; review_version: number } & QueryResultRow
    >(
      `SELECT id, project_id, episode_id, review_version
         FROM script_revision
        WHERE workspace_id = $1 AND id = $2 AND to_jsonb(script_revision)->>'deleted_at' IS NULL
          AND EXISTS (SELECT 1 FROM project p WHERE p.id=script_revision.project_id AND p.workspace_id=script_revision.workspace_id
            AND p.archived_at IS NULL AND p.status='ACTIVE')`,
      [workspaceId, revisionId],
    );
    const row = result.rows[0];
    if (!row) throw new PersistenceError("NOT_FOUND", "Script revision not found");
    return {
      id: row.id,
      projectId: row.project_id,
      episodeId: row.episode_id,
      reviewVersion: row.review_version,
    };
  }

  async listScriptRevisions(
    workspaceId: string,
    projectId: string,
    episodeId: string,
    cursor?: string,
    limit = 20,
  ): Promise<ScriptRevisionPage> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new PersistenceError("VALIDATION_ERROR", "Script revision page size is invalid");
    }
    let cursorRevisionNo: number | null = null;
    if (cursor !== undefined) {
      if (!/^[1-9][0-9]*$/.test(cursor)) {
        throw new PersistenceError("VALIDATION_ERROR", "Script revision cursor is invalid");
      }
      cursorRevisionNo = Number(cursor);
      if (!Number.isSafeInteger(cursorRevisionNo) || cursorRevisionNo > 2_147_483_647) {
        throw new PersistenceError("VALIDATION_ERROR", "Script revision cursor is invalid");
      }
    }

    const client = await this.pool.connect();
    try {
      const params: unknown[] = [workspaceId, projectId, episodeId, limit + 1];
      let cursorSql = "";
      if (cursorRevisionNo !== null) {
        params.push(cursorRevisionNo);
        cursorSql = "AND revision_no < $5";
      }
      const result = await client.query<QueryResultRow>(
        `SELECT id, episode_id, project_id, revision_no, source_story_revision_id,
                content_json, content_hash, review_status, freshness_status,
                review_version, created_by, created_at
           FROM script_revision
          WHERE workspace_id = $1
            AND project_id = $2
            AND episode_id = $3
            AND to_jsonb(script_revision)->>'deleted_at' IS NULL
            AND EXISTS (SELECT 1 FROM project p WHERE p.id=script_revision.project_id AND p.workspace_id=script_revision.workspace_id
              AND p.archived_at IS NULL AND p.status='ACTIVE')
            ${cursorSql}
          ORDER BY revision_no DESC
          LIMIT $4`,
        params,
      );
      const items = result.rows.slice(0, limit).map((row) => ({
        id: String(row.id),
        episodeId: String(row.episode_id),
        projectId: String(row.project_id),
        revisionNo: Number(row.revision_no),
        sourceStoryRevisionId: String(row.source_story_revision_id),
        content: row.content_json,
        contentHash: String(row.content_hash),
        reviewStatus: String(row.review_status),
        freshnessStatus: String(row.freshness_status),
        reviewVersion: Number(row.review_version),
        createdBy: String(row.created_by),
        createdAt: new Date(row.created_at as Date | string).toISOString(),
      }));
      const last = items.at(-1);
      return {
        items,
        nextCursor: result.rows.length > limit && last ? String(last.revisionNo) : null,
      };
    } finally {
      client.release();
    }
  }

  async approveScript(input: {
    workspaceId: string;
    episodeId: string;
    revisionId: string;
    expectedVersion: number;
    expectedReviewVersion: number;
    reviewedBy: string;
    reviewNote?: string | null;
    traceId?: string;
  }): Promise<void> {
    await withTransaction(this.pool, async (client) => {
      await this.approveScriptInTransaction(client, input);
    });
  }

  async approveScriptInTransaction(
    client: PoolClient,
    input: {
      workspaceId: string;
      episodeId: string;
      revisionId: string;
      expectedVersion: number;
      expectedReviewVersion: number;
      reviewedBy: string;
      reviewNote?: string | null;
      traceId?: string;
    },
  ): Promise<ReviewTransitioned> {
    await lockAggregateForRevision(
      client,
      "episode",
      input.episodeId,
      input.workspaceId,
      input.expectedVersion,
    );
    const source = await client.query<
      {
        project_id: string;
        freshness_status: string;
        source_story_revision_id: string;
        current_script_revision_id: string | null;
        current_story_revision_id: string | null;
        approved_story_revision_id: string | null;
        source_review_status: string;
        source_freshness_status: string;
      } & QueryResultRow
    >(
      `SELECT sr.project_id, sr.freshness_status, sr.source_story_revision_id,
              e.current_script_revision_id,
              p.current_story_revision_id,
              p.approved_story_revision_id,
              source.review_status AS source_review_status,
              source.freshness_status AS source_freshness_status
         FROM script_revision sr
         JOIN episode e
           ON e.id = sr.episode_id
          AND e.workspace_id = sr.workspace_id
          AND e.project_id = sr.project_id
         JOIN project p
           ON p.id = sr.project_id
          AND p.workspace_id = sr.workspace_id
         JOIN story_revision source
           ON source.id = sr.source_story_revision_id
          AND source.project_id = sr.project_id
          AND source.workspace_id = sr.workspace_id
        WHERE sr.id = $1 AND sr.episode_id = $2 AND sr.workspace_id = $3
          AND to_jsonb(sr)->>'deleted_at' IS NULL
        FOR UPDATE OF sr`,
      [input.revisionId, input.episodeId, input.workspaceId],
    );
    const sourceRow = source.rows[0];
    if (!sourceRow) throw new PersistenceError("NOT_FOUND", "Script revision not found");
    if (sourceRow.current_script_revision_id !== input.revisionId) {
      throw new PersistenceError(
        "REVISION_CONFLICT",
        "Only the current script revision can be approved",
      );
    }
    if (sourceRow.freshness_status !== "CURRENT") {
      throw new PersistenceError("SOURCE_STALE", "Stale script revision cannot be approved");
    }
    const historicalOriginal = sourceRow.approved_story_revision_id !== null && sourceRow.current_story_revision_id === sourceRow.approved_story_revision_id
      && sourceRow.current_story_revision_id !== sourceRow.source_story_revision_id
      && await isShortSequelOriginalEpisode(client, { workspaceId: input.workspaceId, projectId: sourceRow.project_id }, input.episodeId);
    if (
      (!historicalOriginal && (sourceRow.current_story_revision_id !== sourceRow.source_story_revision_id ||
        sourceRow.approved_story_revision_id !== sourceRow.source_story_revision_id)) ||
      sourceRow.source_review_status !== "APPROVED" ||
      sourceRow.source_freshness_status !== "CURRENT"
    ) {
      throw new PersistenceError(
        "REVIEW_REQUIRED",
        "Script source must be the current approved story revision",
      );
    }

    const workbenchRevision = await client.query<{ content_json: unknown; project_id: string }>(
      "SELECT content_json, project_id FROM script_revision WHERE id = $1 AND workspace_id = $2", [input.revisionId, input.workspaceId]);
    const workbenchRow = workbenchRevision.rows[0];
    if (!workbenchRow) throw new PersistenceError("NOT_FOUND", "Script revision not found");
    await assertWorkbenchScript(client, { workspaceId: input.workspaceId, projectId: workbenchRow.project_id,
      episodeId: input.episodeId, sourceStoryRevisionId: sourceRow.source_story_revision_id, content: workbenchRow.content_json }, "approve");

    const reviewVersion = await applyReview(client, {
      table: "script_revision",
      revisionId: input.revisionId,
      workspaceId: input.workspaceId,
      expectedVersion: input.expectedVersion,
      expectedReviewVersion: input.expectedReviewVersion,
      to: "APPROVED",
      reviewedBy: input.reviewedBy,
      reviewNote: input.reviewNote ?? null,
      traceId: input.traceId,
    });
    const rowVersion = await bumpPointer(
      client,
      "episode",
      input.episodeId,
      input.workspaceId,
      input.expectedVersion,
      "approved_script_revision_id",
      input.revisionId,
    );
    const invalidated = await staleShortSequelDraftsIn(client, { workspaceId: input.workspaceId, projectId: sourceRow.project_id,
      traceId: input.traceId }, { episodeId: input.episodeId, revisionId: input.revisionId });
    const traceId = input.traceId ?? "m2-text-chain";
    for (const revisionId of invalidated) {
      if (await staleFromScript(client, input.workspaceId, revisionId, traceId)) {
        await enqueueStaleRecalculation(client, input.workspaceId, sourceRow.project_id, "SOURCE_SCRIPT_REPLACED", `script_revision:${revisionId}`);
      }
    }
    return { reviewVersion, rowVersion };
  }

  async approveCharacter(input: AggregateApproval): Promise<void> {
    await approveEntityRevision(this.pool, {
      ...input,
      parentTable: "character",
      revisionTable: "character_revision",
    });
  }

  async approveLocation(input: AggregateApproval): Promise<void> {
    await approveEntityRevision(this.pool, {
      ...input,
      parentTable: "location",
      revisionTable: "location_revision",
    });
  }

  async approveScene(input: AggregateApproval): Promise<void> {
    await withTransaction(this.pool, async (client) => {
      const parentId = await lockCurrentRevision(client, {
        parentTable: "scene",
        revisionTable: "scene_revision",
        parentId: input.parentId,
        revisionId: input.revisionId,
        workspaceId: input.workspaceId,
        expectedVersion: input.expectedVersion,
      });
      const source = await client.query<{ ok: boolean } & QueryResultRow>(
        `SELECT (
            m2_script_source_is_usable(sr.workspace_id, sr.project_id, 'scene_revision', sr.id, sr.source_script_revision_id)
            AND (
              sr.location_revision_id IS NULL
              OR (
                loc.current_revision_id = sr.location_revision_id
                AND loc.approved_revision_id = sr.location_revision_id
                AND location_revision.review_status = 'APPROVED'
                AND location_revision.freshness_status = 'CURRENT'
              )
            )
          ) AS ok
           FROM scene_revision sr
           JOIN episode e ON e.id = sr.episode_id AND e.workspace_id = sr.workspace_id
           JOIN script_revision script ON script.id = sr.source_script_revision_id
           LEFT JOIN location_revision ON location_revision.id = sr.location_revision_id
           LEFT JOIN location loc ON loc.id = location_revision.location_id
          WHERE sr.id = $1 AND sr.scene_id = $2 AND sr.workspace_id = $3`,
        [input.revisionId, parentId, input.workspaceId],
      );
      if (source.rows[0]?.ok !== true) {
        throw new PersistenceError(
          "REVIEW_REQUIRED",
          "Scene source must be the current approved script revision",
        );
      }
      await finishApproval(client, input, "scene", "scene_revision");
    });
  }

  async approveShot(input: AggregateApproval): Promise<void> {
    await withTransaction(this.pool, async (client) => {
      const parentId = await lockCurrentRevision(client, {
        parentTable: "shot",
        revisionTable: "shot_revision",
        parentId: input.parentId,
        revisionId: input.revisionId,
        workspaceId: input.workspaceId,
        expectedVersion: input.expectedVersion,
      });
      const source = await client.query<{ ok: boolean } & QueryResultRow>(
        `SELECT (
            scene.current_revision_id = shot_revision.source_scene_revision_id
            AND scene.approved_revision_id = shot_revision.source_scene_revision_id
            AND scene_revision.review_status = 'APPROVED'
            AND scene_revision.freshness_status = 'CURRENT'
          ) AS ok
           FROM shot_revision
           JOIN scene ON scene.id = shot_revision.scene_id AND scene.workspace_id = shot_revision.workspace_id
           JOIN scene_revision ON scene_revision.id = shot_revision.source_scene_revision_id
          WHERE shot_revision.id = $1 AND shot_revision.shot_id = $2 AND shot_revision.workspace_id = $3`,
        [input.revisionId, parentId, input.workspaceId],
      );
      if (source.rows[0]?.ok !== true) {
        throw new PersistenceError(
          "REVIEW_REQUIRED",
          "Shot source must be the current approved scene revision",
        );
      }
      const invalidScript = await client.query(
        `SELECT 1 FROM script_revision_consumer_source edge
          WHERE edge.workspace_id = $1 AND edge.consumer_type = 'shot_revision' AND edge.consumer_revision_id = $2
            AND m2_script_source_is_usable(edge.workspace_id, edge.project_id, edge.consumer_type,
                  edge.consumer_revision_id, edge.script_revision_id) IS NOT TRUE LIMIT 1`,
        [input.workspaceId, input.revisionId],
      );
      if (invalidScript.rows[0]) {
        throw new PersistenceError(
          "REVIEW_REQUIRED",
          "Shot script inputs must match the current approved script",
        );
      }
      const characterDependencies = await client.query<
        { character_revision_id: string; ok: boolean } & QueryResultRow
      >(
        `SELECT refs.character_revision_id,
                (
                  character.current_revision_id = character_revision.id
                  AND character.approved_revision_id = character_revision.id
                  AND character_revision.review_status = 'APPROVED'
                  AND character_revision.freshness_status = 'CURRENT'
                ) AS ok
           FROM shot_character_reference refs
           JOIN character_revision
             ON character_revision.id = refs.character_revision_id
            AND character_revision.workspace_id = refs.workspace_id
            AND character_revision.project_id = refs.project_id
           JOIN character
             ON character.id = character_revision.character_id
            AND character.workspace_id = character_revision.workspace_id
          WHERE refs.shot_revision_id = $1
            AND refs.workspace_id = $2
          FOR SHARE OF character_revision, character`,
        [input.revisionId, input.workspaceId],
      );
      if (characterDependencies.rows.some((row) => row.ok !== true)) {
        throw new PersistenceError(
          "REVIEW_REQUIRED",
          "Shot character references must be current approved character revisions",
        );
      }
      await finishApproval(client, input, "shot", "shot_revision");
    });
  }

  async createShotRevision(input: {
    workspaceId: string;
    projectId: string;
    sceneId: string;
    shotId: string;
    sourceSceneRevisionId: string;
    ordinal: number;
    shotType: string;
    camera: string;
    action: string;
    dialogue: string | null;
    durationHint: string | null;
    promptText: string;
    createdBy: string;
    expectedVersion: number;
    traceId?: string;
  }): Promise<RevisionCreated> {
    const contentHash = canonicalInputHash({
      schema: "m2.shot.revision.v1",
      sourceSceneRevisionId: input.sourceSceneRevisionId,
      ordinal: input.ordinal,
      shotType: input.shotType,
      camera: input.camera,
      action: input.action,
      dialogue: input.dialogue,
      durationHint: input.durationHint,
      promptText: input.promptText,
    });
    return withTransaction(this.pool, async (client) => {
      await lockAggregateForRevision(
        client,
        "shot",
        input.shotId,
        input.workspaceId,
        input.expectedVersion,
      );
      const source = await client.query<
        { freshness_status: string; current_revision_id: string | null } & QueryResultRow
      >(
        `SELECT revision.freshness_status, scene.current_revision_id
           FROM scene
           JOIN scene_revision revision ON revision.scene_id = scene.id
             AND revision.project_id = scene.project_id AND revision.workspace_id = scene.workspace_id
          WHERE revision.id = $1 AND scene.id = $2 AND scene.project_id = $3 AND scene.workspace_id = $4
            AND EXISTS (
              SELECT 1 FROM shot WHERE id = $5 AND scene_id = scene.id
                AND project_id = scene.project_id AND workspace_id = scene.workspace_id
            )
          FOR UPDATE OF scene FOR SHARE OF revision`,
        [
          input.sourceSceneRevisionId,
          input.sceneId,
          input.projectId,
          input.workspaceId,
          input.shotId,
        ],
      );
      if (!source.rows[0])
        throw new PersistenceError("NOT_FOUND", "Source scene revision not found");
      if (
        source.rows[0].freshness_status !== "CURRENT" ||
        source.rows[0].current_revision_id !== input.sourceSceneRevisionId
      ) {
        throw new PersistenceError(
          "SOURCE_STALE",
          "Shots require the current fresh scene revision",
        );
      }
      const next = await client.query<{ revision_no: number } & QueryResultRow>(
        `SELECT COALESCE(MAX(revision_no), 0)::int + 1 AS revision_no FROM shot_revision WHERE shot_id = $1`,
        [input.shotId],
      );
      const revisionNo = next.rows[0]?.revision_no ?? 1;
      const inserted = await client.query<{ id: string } & QueryResultRow>(
        `INSERT INTO shot_revision
          (workspace_id, project_id, scene_id, shot_id, revision_no, source_scene_revision_id,
           ordinal, shot_type, camera, action, dialogue, duration_hint, prompt_text, content_hash, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
         RETURNING id`,
        [
          input.workspaceId,
          input.projectId,
          input.sceneId,
          input.shotId,
          revisionNo,
          input.sourceSceneRevisionId,
          input.ordinal,
          input.shotType,
          input.camera,
          input.action,
          input.dialogue,
          input.durationHint,
          input.promptText,
          contentHash,
          input.createdBy,
        ],
      );
      const revisionId = inserted.rows[0]?.id;
      if (!revisionId)
        throw new PersistenceError("REVISION_CREATE_FAILED", "Shot revision was not created");
      const rowVersion = await bumpPointer(
        client,
        "shot",
        input.shotId,
        input.workspaceId,
        input.expectedVersion,
        "current_revision_id",
        revisionId,
      );
      await emitCurrentRevisionEvent(
        client,
        input.workspaceId,
        input.projectId,
        "Shot",
        input.shotId,
        revisionId,
        rowVersion,
        input.traceId ?? "m2-text-chain",
      );
      return { revisionId, revisionNo, contentHash, rowVersion };
    });
  }
}

interface ReviewTransition {
  table:
    | "story_revision"
    | "script_revision"
    | "character_revision"
    | "location_revision"
    | "scene_revision"
    | "shot_revision";
  revisionId: string;
  workspaceId: string;
  expectedVersion: number;
  expectedReviewVersion: number;
  to: ReviewStatus;
  reviewedBy?: string;
  reviewNote?: string | null;
  traceId?: string;
}

const reviewParents = {
  story_revision: {
    parentTable: "project",
    parentColumn: "project_id",
    versionColumn: "version",
    currentColumn: "current_story_revision_id",
  },
  script_revision: {
    parentTable: "episode",
    parentColumn: "episode_id",
    versionColumn: "row_version",
    currentColumn: "current_script_revision_id",
  },
  character_revision: {
    parentTable: "character",
    parentColumn: "character_id",
    versionColumn: "row_version",
    currentColumn: "current_revision_id",
  },
  location_revision: {
    parentTable: "location",
    parentColumn: "location_id",
    versionColumn: "row_version",
    currentColumn: "current_revision_id",
  },
  scene_revision: {
    parentTable: "scene",
    parentColumn: "scene_id",
    versionColumn: "row_version",
    currentColumn: "current_revision_id",
  },
  shot_revision: {
    parentTable: "shot",
    parentColumn: "shot_id",
    versionColumn: "row_version",
    currentColumn: "current_revision_id",
  },
} as const;

async function lockParentForReview(client: PoolClient, input: ReviewTransition): Promise<string> {
  const scope = await client.query<{ project_id: string } & QueryResultRow>(
    `SELECT project_id FROM ${input.table} WHERE id = $1 AND workspace_id = $2`,
    [input.revisionId, input.workspaceId],
  );
  if (!scope.rows[0]) throw new PersistenceError("NOT_FOUND", "Revision not found");
  await lockProject(client, scope.rows[0].project_id, input.workspaceId);
  const parent = reviewParents[input.table];
  const located = await client.query<{ parent_id: string } & QueryResultRow>(
    `SELECT ${parent.parentColumn} AS parent_id FROM ${input.table} WHERE id = $1 AND workspace_id = $2`,
    [input.revisionId, input.workspaceId],
  );
  const parentId = located.rows[0]?.parent_id;
  if (!parentId) throw new PersistenceError("NOT_FOUND", "Revision not found");
  const locked = await client.query<
    { aggregate_version: number; current_revision_id: string | null } & QueryResultRow
  >(
    `SELECT ${parent.versionColumn} AS aggregate_version, ${parent.currentColumn} AS current_revision_id
       FROM ${parent.parentTable}
      WHERE id = $1 AND workspace_id = $2
      FOR UPDATE`,
    [parentId, input.workspaceId],
  );
  const row = locked.rows[0];
  if (!row) throw new PersistenceError("NOT_FOUND", "Aggregate not found");
  if (row.aggregate_version !== input.expectedVersion) {
    throw new PersistenceError("REVISION_CONFLICT", "Aggregate version did not match");
  }
  if (row.current_revision_id !== input.revisionId) {
    throw new PersistenceError(
      "REVISION_CONFLICT",
      "Only the current revision can change review state",
    );
  }
  return parentId;
}

async function bumpReviewParentVersion(
  client: PoolClient,
  input: ReviewTransition,
  parentId: string,
): Promise<number> {
  const parent = reviewParents[input.table];
  const updated = await client.query<{ aggregate_version: number } & QueryResultRow>(
    `UPDATE ${parent.parentTable}
        SET ${parent.versionColumn} = ${parent.versionColumn} + 1,
            updated_at = now()
      WHERE id = $1
        AND workspace_id = $2
        AND ${parent.versionColumn} = $3
        AND ${parent.currentColumn} = $4
      RETURNING ${parent.versionColumn} AS aggregate_version`,
    [parentId, input.workspaceId, input.expectedVersion, input.revisionId],
  );
  const row = updated.rows[0];
  if (!row) {
    throw new PersistenceError(
      "REVISION_CONFLICT",
      "Aggregate version changed during review transition",
    );
  }
  return row.aggregate_version;
}

async function applyReview(client: PoolClient, input: ReviewTransition): Promise<number> {
  const current = await client.query<
    { review_status: ReviewStatus; freshness_status: string; project_id: string } & QueryResultRow
  >(
    `SELECT review_status, freshness_status, project_id FROM ${input.table} WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
    [input.revisionId, input.workspaceId],
  );
  const row = current.rows[0];
  if (!row) throw new PersistenceError("NOT_FOUND", "Revision not found");
  if (row.freshness_status !== "CURRENT") {
    throw new PersistenceError("SOURCE_STALE", "Stale revision cannot change review state");
  }
  assertReviewTransition(row.review_status, input.to);
  const reviewed = input.to === "APPROVED" || input.to === "REJECTED";
  const updated = await client.query<{ review_version: number } & QueryResultRow>(
    `UPDATE ${input.table}
        SET review_status = $4,
            review_version = review_version + 1,
            reviewed_by = CASE WHEN $5::boolean THEN $6 ELSE reviewed_by END,
            reviewed_at = CASE WHEN $5::boolean THEN now() ELSE reviewed_at END,
            review_note = CASE WHEN $5::boolean THEN $7 ELSE review_note END,
            reviewed_content_hash = CASE WHEN $5::boolean THEN content_hash ELSE reviewed_content_hash END
      WHERE id = $1 AND workspace_id = $2 AND review_version = $3
      RETURNING review_version`,
    [
      input.revisionId,
      input.workspaceId,
      input.expectedReviewVersion,
      input.to,
      reviewed,
      input.reviewedBy ?? null,
      input.reviewNote ?? null,
    ],
  );
  const version = updated.rows[0]?.review_version;
  if (!version) throw new PersistenceError("REVISION_CONFLICT", "Review version did not match");
  const aggregateType = input.table
    .split("_")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
  await client.query(
    `INSERT INTO domain_event
      (workspace_id, project_id, aggregate_type, aggregate_id, event_type, payload_json, trace_id)
     VALUES ($1, $2, $3, $4, 'revision.review', $5::jsonb, $6)`,
    [
      input.workspaceId,
      row.project_id,
      aggregateType,
      input.revisionId,
      JSON.stringify({
        revisionId: input.revisionId,
        reviewStatus: input.to,
        reviewVersion: version,
      }),
      input.traceId ?? "m2-text-chain",
    ],
  );
  return version;
}

interface AggregateApproval {
  workspaceId: string;
  parentId: string;
  revisionId: string;
  expectedVersion: number;
  expectedReviewVersion: number;
  reviewedBy: string;
  reviewNote?: string | null;
  traceId?: string;
}

async function lockProject(
  client: PoolClient,
  projectId: string,
  workspaceId: string,
): Promise<void> {
  const locked = await client.query(
    "SELECT id FROM project WHERE id = $1 AND workspace_id = $2 AND archived_at IS NULL AND status = 'ACTIVE' FOR UPDATE",
    [projectId, workspaceId],
  );
  if (!locked.rows[0]) throw new PersistenceError("NOT_FOUND", "Project not found");
  const pending = await client.query(
    `SELECT 1 FROM stale_recalculation
      WHERE workspace_id = $1 AND project_id = $2 AND status IN ('PENDING', 'RUNNING')
      LIMIT 1`,
    [workspaceId, projectId],
  );
  if (pending.rows[0]) {
    throw new PersistenceError("SOURCE_STALE", "Project dependency propagation is incomplete");
  }
}

async function lockProjectForAggregate(
  client: PoolClient,
  table: "project" | "episode" | "character" | "location" | "scene" | "shot",
  id: string,
  workspaceId: string,
): Promise<void> {
  if (table === "project") {
    await lockProject(client, id, workspaceId);
    return;
  }
  const located = await client.query<{ project_id: string } & QueryResultRow>(
    `SELECT project_id FROM ${table} WHERE id = $1 AND workspace_id = $2`,
    [id, workspaceId],
  );
  if (!located.rows[0]) throw new PersistenceError("NOT_FOUND", "Aggregate not found");
  await lockProject(client, located.rows[0].project_id, workspaceId);
}

async function lockCurrentRevision(
  client: PoolClient,
  input: {
    parentTable: "character" | "location" | "scene" | "shot";
    revisionTable: "character_revision" | "location_revision" | "scene_revision" | "shot_revision";
    parentId: string;
    revisionId: string;
    workspaceId: string;
    expectedVersion: number;
  },
): Promise<string> {
  await lockProjectForAggregate(client, input.parentTable, input.parentId, input.workspaceId);
  const parent = await client.query<
    { row_version: number; current_revision_id: string | null } & QueryResultRow
  >(
    `SELECT row_version, current_revision_id FROM ${input.parentTable}
      WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
    [input.parentId, input.workspaceId],
  );
  const row = parent.rows[0];
  if (!row) throw new PersistenceError("NOT_FOUND", "Aggregate not found");
  if (row.row_version !== input.expectedVersion) {
    throw new PersistenceError("REVISION_CONFLICT", "Aggregate version did not match");
  }
  if (row.current_revision_id !== input.revisionId) {
    throw new PersistenceError("REVISION_CONFLICT", "Only the current revision can be approved");
  }
  const owned = await client.query(
    `SELECT id FROM ${input.revisionTable} WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
    [input.revisionId, input.workspaceId],
  );
  if (!owned.rows[0]) throw new PersistenceError("NOT_FOUND", "Revision not found");
  return input.parentId;
}

async function finishApproval(
  client: PoolClient,
  input: AggregateApproval,
  parentTable: "character" | "location" | "scene" | "shot",
  revisionTable: ReviewTransition["table"],
): Promise<void> {
  await applyReview(client, {
    table: revisionTable,
    revisionId: input.revisionId,
    workspaceId: input.workspaceId,
    expectedVersion: input.expectedVersion,
    expectedReviewVersion: input.expectedReviewVersion,
    to: "APPROVED",
    reviewedBy: input.reviewedBy,
    reviewNote: input.reviewNote,
    traceId: input.traceId,
  });
  await bumpPointer(
    client,
    parentTable,
    input.parentId,
    input.workspaceId,
    input.expectedVersion,
    "approved_revision_id",
    input.revisionId,
  );
}

async function approveEntityRevision(
  pool: DatabasePool,
  input: AggregateApproval & {
    parentTable: "character" | "location";
    revisionTable: "character_revision" | "location_revision";
  },
): Promise<void> {
  await withTransaction(pool, (client) => approveEntityRevisionInTransaction(client, input));
}

async function approveEntityRevisionInTransaction(
  client: PoolClient,
  input: AggregateApproval & {
    parentTable: "character" | "location";
    revisionTable: "character_revision" | "location_revision";
  },
): Promise<void> {
  const edgeTable =
    input.parentTable === "character"
      ? "character_revision_script_source"
      : "location_revision_script_source";
  const edgeColumn =
    input.parentTable === "character" ? "character_revision_id" : "location_revision_id";
    await lockCurrentRevision(client, input);
    const invalid = await client.query(
      `SELECT 1
         FROM ${edgeTable} edge
         JOIN script_revision sr ON sr.id = edge.script_revision_id
         JOIN episode e ON e.id = sr.episode_id AND e.workspace_id = sr.workspace_id
        WHERE edge.${edgeColumn} = $1 AND edge.workspace_id = $2
          AND m2_script_source_is_usable(edge.workspace_id, edge.project_id, '${input.revisionTable}',
                edge.${edgeColumn}, edge.script_revision_id) IS NOT TRUE LIMIT 1`,
      [input.revisionId, input.workspaceId],
    );
    const sourceCount = await client.query(
      `SELECT 1 FROM ${edgeTable} WHERE ${edgeColumn} = $1 AND workspace_id = $2 LIMIT 1`,
      [input.revisionId, input.workspaceId],
    );
    if (invalid.rows[0] || !sourceCount.rows[0]) {
      throw new PersistenceError(
        "REVIEW_REQUIRED",
        "Entity source must be a current approved script revision",
      );
    }
    await finishApproval(client, input, input.parentTable, input.revisionTable);
}

async function emitCurrentRevisionEvent(
  client: PoolClient,
  workspaceId: string,
  projectId: string,
  aggregateType: string,
  aggregateId: string,
  revisionId: string,
  rowVersion: number,
  traceId: string,
): Promise<void> {
  await client.query(
    `INSERT INTO domain_event
      (workspace_id, project_id, aggregate_type, aggregate_id, event_type, payload_json, trace_id)
     VALUES ($1, $2, $3, $4, 'revision.current_changed', $5::jsonb, $6)`,
    [
      workspaceId,
      projectId,
      aggregateType,
      aggregateId,
      JSON.stringify({ revisionId, rowVersion }),
      traceId,
    ],
  );
}

/**
 * Creates the project's episodes 1..N on story approval, N being its episode plan (three without a plan). Existing
 * episodes keep their ids; afterwards the project must have exactly 1..N, or the approval rolls back.
 */
async function ensureEpisodes(
  client: PoolClient,
  workspaceId: string,
  projectId: string,
): Promise<void> {
  const { episodeCount, writingMode } = await projectEpisodePlanIn(client, workspaceId, projectId);
  await client.query(
    `INSERT INTO episode (workspace_id, project_id, episode_no, title)
     SELECT $1, $2, episode_no, 'Episode ' || episode_no::text
       FROM generate_series(1, $3::int) AS required(episode_no)
     ON CONFLICT (project_id, episode_no) DO NOTHING`,
    [workspaceId, projectId, episodeCount],
  );
  const rows = await client.query<{ episode_no: number } & QueryResultRow>(
    `SELECT episode_no FROM episode WHERE workspace_id = $1 AND project_id = $2`,
    [workspaceId, projectId],
  );
  // A series work's episodes are text episodes (1–60); a short-drama work keeps the production episode set (1–6).
  if (writingMode === "series") assertSeriesEpisodeSet(rows.rows.map((row) => row.episode_no), episodeCount);
  else assertProductionEpisodeSet(rows.rows.map((row) => row.episode_no), episodeCount);
}

const STALE_SYNC_LIMIT = 200;

function parseStaleRoot(ref: string): {
  table: "story_revision" | "script_revision" | "character_revision" | "location_revision" | "scene_revision" | "shot_revision";
  id: string;
} {
  const matched =
    /^(story_revision|script_revision|character_revision|location_revision|scene_revision|shot_revision):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(
      ref,
    );
  if (!matched || !matched[2]) {
    throw new PersistenceError("INVALID_STALE_ROOT", "Unsupported stale propagation root");
  }
  return {
    table: matched[1] as "story_revision" | "script_revision" | "character_revision" | "location_revision" | "scene_revision" | "shot_revision",
    id: matched[2],
  };
}

async function enqueueStaleRecalculation(
  client: PoolClient,
  workspaceId: string,
  projectId: string,
  reason: string,
  staleFromRef: string,
): Promise<void> {
  await client.query(
    `INSERT INTO stale_recalculation
      (workspace_id, project_id, stale_from_ref, reason, status)
     VALUES ($1, $2, $3, $4, 'PENDING')
     ON CONFLICT (workspace_id, project_id, stale_from_ref) DO UPDATE
       SET reason = EXCLUDED.reason, status = 'PENDING', updated_at = now()
       WHERE stale_recalculation.status = 'DONE'`,
    [workspaceId, projectId, staleFromRef, reason],
  );
}

async function markStale(
  client: PoolClient,
  table: string,
  idsSql: string,
  params: unknown[],
  reason: string,
  staleFromRef: string,
  traceId: string,
): Promise<boolean> {
  const root = parseStaleRoot(staleFromRef);
  const reasonParam = params.length + 1;
  const refParam = params.length + 2;
  const traceParam = params.length + 3;
  const aggregateTypeParam = params.length + 4;
  const aggregateType = table
    .split("_")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
  const updated = await client.query<{ has_more: boolean } & QueryResultRow>(
    `WITH candidates AS (
       SELECT DISTINCT candidate.id
         FROM ${table} candidate
         JOIN (${idsSql}) AS source_ids(id) ON source_ids.id = candidate.id
        WHERE candidate.workspace_id = $1
          AND candidate.project_id = (
            SELECT project_id FROM ${root.table}
             WHERE workspace_id = $1 AND id = split_part($${refParam}, ':', 2)::uuid
          )
          AND candidate.freshness_status = 'CURRENT'
        ORDER BY candidate.id
        LIMIT ${STALE_SYNC_LIMIT + 1}
     ),
     selected AS (
       SELECT id FROM candidates ORDER BY id LIMIT ${STALE_SYNC_LIMIT}
     ),
     updated AS (
       UPDATE ${table}
          SET freshness_status = 'STALE',
              review_version = review_version + 1,
              stale_reason = COALESCE(stale_reason, $${reasonParam}),
              stale_from_ref = COALESCE(stale_from_ref, $${refParam})
        WHERE workspace_id = $1
          AND freshness_status = 'CURRENT'
          AND id IN (SELECT id FROM selected)
       RETURNING id, project_id
     ),
     inserted_events AS (
       INSERT INTO domain_event
         (workspace_id, project_id, aggregate_type, aggregate_id, event_type, payload_json, trace_id)
       SELECT $1,
              project_id,
              $${aggregateTypeParam},
              id,
              'revision.stale',
              jsonb_build_object(
                'revisionId', id,
                'freshnessStatus', 'STALE',
                'staleReason', $${reasonParam},
                'staleFromRef', $${refParam}
              ),
              $${traceParam}
         FROM updated
       RETURNING 1
     )
     SELECT (SELECT COUNT(*) FROM candidates) > ${STALE_SYNC_LIMIT} AS has_more`,
    [...params, reason, staleFromRef, traceId, aggregateType],
  );
  return updated.rows[0]?.has_more === true;
}

const STORY_STALE_REASON = "SOURCE_STORY_REPLACED";

function encodeStoryStaleReason(episodes: readonly number[] | null): string {
  return episodes ? `SOURCE_STORY_OUTLINE_REPLACED:${episodes.join(",")}` : STORY_STALE_REASON;
}

function storyStaleEpisodes(reason: string): number[] | null {
  const outline = /^SOURCE_STORY_OUTLINE_REPLACED:([1-6](?:,[1-6])*)$/.exec(reason);
  return outline ? outline[1]!.split(",").map(Number) : null;
}

async function staleFromStory(
  client: PoolClient,
  workspaceId: string,
  storyRevisionId: string,
  traceId: string,
  episodes: readonly number[] | null = null,
): Promise<boolean> {
  const reason = STORY_STALE_REASON;
  const staleFromRef = `story_revision:${storyRevisionId}`;
  const params = [workspaceId, storyRevisionId, episodes];
  const scriptIds = `SELECT r.id FROM script_revision r
    JOIN episode e ON e.id = r.episode_id AND e.workspace_id = r.workspace_id AND e.project_id = r.project_id
    WHERE r.workspace_id = $1 AND r.source_story_revision_id = $2
      AND ($3::smallint[] IS NULL OR e.episode_no = ANY($3::smallint[]))`;
  const sceneIds = `SELECT id FROM scene_revision WHERE workspace_id = $1 AND source_script_revision_id IN (${scriptIds})`;
  const shotIds = `SELECT id FROM shot_revision WHERE workspace_id = $1 AND source_scene_revision_id IN (${sceneIds})`;
  const characterIds = `SELECT character_revision_id FROM character_revision_script_source
    WHERE workspace_id = $1 AND script_revision_id IN (${scriptIds})`;
  const locationIds = `SELECT location_revision_id FROM location_revision_script_source
    WHERE workspace_id = $1 AND script_revision_id IN (${scriptIds})`;

  let hasMore = false;
  for (const [table, ids] of [
    ["script_revision", scriptIds],
    ["scene_revision", sceneIds],
    ["shot_revision", shotIds],
    ["character_revision", characterIds],
    ["location_revision", locationIds],
  ] as const) {
    hasMore = (await markStale(client, table, ids, params, reason, staleFromRef, traceId)) || hasMore;
  }
  return (await staleSharedDescendants(client, reason, staleFromRef, params, locationIds, characterIds, traceId)) || hasMore;
}

async function staleFromScript(
  client: PoolClient,
  workspaceId: string,
  scriptRevisionId: string,
  traceId: string,
): Promise<boolean> {
  const reason = "SOURCE_SCRIPT_REPLACED";
  const staleFromRef = `script_revision:${scriptRevisionId}`;
  const params = [workspaceId, scriptRevisionId];
  const characterIds = affectedScriptConsumerIds("character_revision");
  const locationIds = affectedScriptConsumerIds("location_revision");
  const directSceneIds = affectedScriptConsumerIds("scene_revision");
  const directShotIds = affectedScriptConsumerIds("shot_revision");
  const existedAtReplacement = `AND revision.created_at <= COALESCE(
    (SELECT created_at FROM script_revision_replacement WHERE previous_script_revision_id = $2
      AND workspace_id = $1), 'infinity'::timestamptz)`;
  const sceneIds = `${directSceneIds}
    UNION
    SELECT revision.id FROM scene_revision revision
     WHERE revision.workspace_id = $1 AND revision.location_revision_id IN (${locationIds})
       ${existedAtReplacement}`;
  const shotIds = `${directShotIds}
    UNION
    SELECT revision.id FROM shot_revision revision
     WHERE revision.workspace_id = $1 AND revision.source_scene_revision_id IN (${sceneIds})
       ${existedAtReplacement}
    UNION
    SELECT revision.id FROM shot_revision revision
      JOIN shot_character_reference reference ON reference.shot_revision_id = revision.id
       AND reference.workspace_id = revision.workspace_id AND reference.project_id = revision.project_id
     WHERE revision.workspace_id = $1 AND reference.character_revision_id IN (${characterIds})
       ${existedAtReplacement}`;
  let hasMore = false;
  // Do not short-circuit: every class must run even when an earlier batch has a continuation.
  for (const [table, ids] of [
    ["character_revision", characterIds],
    ["location_revision", locationIds],
    ["scene_revision", sceneIds],
    ["shot_revision", shotIds],
  ] as const) {
    const remaining = await markStale(client, table, ids, params, reason, staleFromRef, traceId);
    hasMore = remaining || hasMore;
  }
  return hasMore;
}

type StaleEntityKind = TextEntityKind | "scene" | "shot";

async function staleFromTextEntity(
  client: PoolClient,
  kind: StaleEntityKind,
  workspaceId: string,
  revisionId: string,
  traceId: string,
): Promise<boolean> {
  const reason = `SOURCE_${kind.toUpperCase()}_REPLACED`;
  const staleFromRef = `${kind}_revision:${revisionId}`;
  const params: [string, string] = [workspaceId, revisionId];
  const sceneIds = kind === "location"
    ? `SELECT id FROM scene_revision WHERE workspace_id = $1 AND location_revision_id = $2`
    : `SELECT id FROM scene_revision WHERE FALSE`;
  const shotIds = kind === "location"
    ? `SELECT id FROM shot_revision WHERE workspace_id = $1
         AND source_scene_revision_id IN (${sceneIds})`
    : kind === "scene"
      ? `SELECT id FROM shot_revision WHERE workspace_id = $1 AND source_scene_revision_id = $2`
      : kind === "shot"
        ? `SELECT id FROM shot_revision WHERE workspace_id = $1 AND id = $2`
        : `SELECT shot_revision_id FROM shot_character_reference
        WHERE workspace_id = $1 AND character_revision_id = $2`;
  let hasMore = false;
  if (kind === "location") {
    hasMore = (await markStale(
      client, "scene_revision", sceneIds, params, reason, staleFromRef, traceId,
    )) || hasMore;
  }
  if (kind !== "shot") {
    hasMore = (await markStale(
      client, "shot_revision", shotIds, params, reason, staleFromRef, traceId,
    )) || hasMore;
  }
  hasMore = (await markTextEntityAssetsStale(
    client, kind, params, sceneIds, shotIds, staleFromRef, traceId,
  )) || hasMore;
  return hasMore;
}

async function markTextEntityAssetsStale(
  client: PoolClient,
  kind: StaleEntityKind,
  params: [string, string],
  sceneIds: string,
  shotIds: string,
  staleFromRef: string,
  traceId: string,
): Promise<boolean> {
  const revisionColumn = `${kind}_revision_id`;
  const updated = await client.query<{ has_more: boolean } & QueryResultRow>(
    `WITH RECURSIVE direct(id) AS (
       SELECT edge.dependent_asset_id FROM asset_revision_dependency edge
        WHERE edge.workspace_id = $1
          AND edge.project_id = (
            SELECT project_id FROM ${kind}_revision WHERE id = $2 AND workspace_id = $1
          )
          AND (
            edge.${revisionColumn} = $2
            OR edge.scene_revision_id IN (${sceneIds})
            OR edge.shot_revision_id IN (${shotIds})
          )
       UNION
       SELECT id FROM asset WHERE workspace_id = $1
         AND source_shot_revision_id IN (${shotIds})
     ),
     affected(id) AS (
       SELECT id FROM direct
       UNION
       SELECT edge.dependent_asset_id FROM asset_dependency edge
        JOIN affected source ON source.id = edge.source_asset_id
       WHERE edge.workspace_id = $1
     ),
     candidates AS (
       SELECT asset.id FROM asset JOIN affected ON affected.id = asset.id
        WHERE asset.workspace_id = $1 AND asset.status = 'ACTIVE'
          AND asset.project_id = (
            SELECT project_id FROM ${kind}_revision WHERE id = $2 AND workspace_id = $1
          )
        ORDER BY asset.id LIMIT ${STALE_SYNC_LIMIT + 1}
     ),
     selected AS (
       SELECT id FROM candidates ORDER BY id LIMIT ${STALE_SYNC_LIMIT}
     ),
     changed AS (
       UPDATE asset SET status = 'STALE', row_version = row_version + 1
        WHERE id IN (SELECT id FROM selected) AND workspace_id = $1 AND status = 'ACTIVE'
       RETURNING id, project_id
     ),
     events AS (
       INSERT INTO domain_event
         (workspace_id, project_id, aggregate_type, aggregate_id, event_type, payload_json, trace_id)
       SELECT $1, project_id, 'Asset', id, 'asset.stale',
              jsonb_build_object('assetId', id, 'staleFromRef', $3::text), $4
         FROM changed RETURNING 1
     )
     SELECT (SELECT COUNT(*) FROM candidates) > ${STALE_SYNC_LIMIT} AS has_more`,
    [...params, staleFromRef, traceId],
  );
  return updated.rows[0]?.has_more === true;
}

async function staleSharedDescendants(
  client: PoolClient,
  reason: string,
  staleFromRef: string,
  params: unknown[],
  locationIdsSql: string,
  characterIdsSql: string,
  traceId: string,
): Promise<boolean> {
  let hasMore = false;
  hasMore =
    (await markStale(
      client,
      "scene_revision",
      `SELECT id FROM scene_revision
      WHERE workspace_id = $1 AND location_revision_id IN (${locationIdsSql})`,
      params,
      reason,
      staleFromRef,
      traceId,
    )) || hasMore;
  hasMore =
    (await markStale(
      client,
      "shot_revision",
      `SELECT shot_revision.id FROM shot_revision
       JOIN scene_revision ON scene_revision.id = shot_revision.source_scene_revision_id
        AND scene_revision.workspace_id = shot_revision.workspace_id
        AND scene_revision.project_id = shot_revision.project_id
      WHERE shot_revision.workspace_id = $1
        AND scene_revision.location_revision_id IN (${locationIdsSql})`,
      params,
      reason,
      staleFromRef,
      traceId,
    )) || hasMore;
  hasMore =
    (await markStale(
      client,
      "shot_revision",
      `SELECT shot_revision_id FROM shot_character_reference
      WHERE workspace_id = $1 AND character_revision_id IN (${characterIdsSql})`,
      params,
      reason,
      staleFromRef,
      traceId,
    )) || hasMore;
  return hasMore;
}
