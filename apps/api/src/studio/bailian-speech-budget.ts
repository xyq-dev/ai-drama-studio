import { randomUUID } from "node:crypto";
import { PersistenceError, type JobPersistenceService } from "@ai-drama/database";
import { creatorAccountIdFromActor } from "@ai-drama/domain";
import type { MembershipStore } from "../membership/membership-store";

export type SpeechReservation = (input: {
  actorId: string; projectId: string; key: string; requestHash: string; characters: number; sample: boolean;
}) => Promise<(outcome: "sent" | "unsent" | "unknown") => Promise<void>>;

export class SpeechRefusal extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

const routeKey = "studio.bailian-speech.v1";
const duplicate = () => new SpeechRefusal(409, "BAILIAN_SPEECH_DUPLICATE", "这次配音已提交，请核对已有录音与账单，未重复提交。");

/** Persist one authorization before touching the provider. Never store the script, audio or API key here. */
export function reserveBailianSpeech(workspaceId: string, jobs: Pick<JobPersistenceService, "runIdempotent">,
  membership: Pick<MembershipStore, "reserve" | "noteRun">, maxCalls: number): SpeechReservation {
  return async ({ actorId, projectId, key, requestHash, characters, sample }) => {
    const accountId = creatorAccountIdFromActor(actorId);
    if (!accountId && actorId !== "server-owner") throw new SpeechRefusal(403, "BAILIAN_SPEECH_FORBIDDEN", "请登录后重试。");
    const taskKey = randomUUID();
    try {
      const reservation = await jobs.runIdempotent({
        workspaceId, actorId, httpMethod: "POST", routeKey, key, requestHash,
        expiresAt: new Date("9999-12-31T00:00:00Z"),
      }, 202, async client => {
        // All API replicas see the same rolling window. The current row has no status until commit.
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [routeKey + ":" + workspaceId]);
        const usage = await client.query<{ used: number }>(
          `SELECT count(*)::int AS used FROM idempotency_record
           WHERE workspace_id=$1 AND route_key=$2 AND response_status=202
           AND created_at >= now() - INTERVAL '24 hours'`, [workspaceId, routeKey]);
        if (!usage.rows[0] || usage.rows[0].used >= maxCalls) {
          throw new SpeechRefusal(429, "BAILIAN_SPEECH_LIMIT", "本站近 24 小时的百炼配音次数已用完，未提交本句。");
        }
        if (accountId) {
          const hold = await membership.reserve(workspaceId, { accountId, feature: "voice", projectId,
            idempotencyKey: key, taskKey, operation: routeKey }, client);
          if (!hold.ok) throw new SpeechRefusal(403, hold.code, hold.message);
          if ("skipped" in hold) throw new SpeechRefusal(503, "BAILIAN_QUOTA_UNAVAILABLE", "暂时无法核验配音额度，未提交本句。");
          if (hold.replay) throw duplicate();
        }
        return { taskKey, characters, sample };
      });
      if (reservation.replayed) throw duplicate();
    } catch (error) {
      if (error instanceof PersistenceError && ["IDEMPOTENCY_KEY_REUSED", "IDEMPOTENCY_IN_PROGRESS"].includes(error.code)) throw duplicate();
      throw error;
    }
    return async outcome => {
      if (accountId) await membership.noteRun({ runId: taskKey, outcome });
    };
  };
}
