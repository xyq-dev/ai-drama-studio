-- Formal dubbing archive. The speech_* drafts are not promoted: speech_voice_revision
-- requires provider_configuration, and speech_take requires generation_job plus job_attempt.
-- Kokoro has neither, and inventing those rows would fake a provider call.
-- Synthesized audio is source_kind DUBBING, not UPLOAD, so it is not treated as a user upload
-- and still has no provider or generation job. AUDIO cannot become APPROVED.
ALTER TABLE asset DROP CONSTRAINT asset_source_kind_check;
ALTER TABLE asset ADD CONSTRAINT asset_source_kind_check CHECK (
  (source_kind = 'PROVIDER' AND source_job_attempt_id IS NOT NULL
    AND source_generation_job_id IS NOT NULL
    AND provider_configuration_id IS NOT NULL AND provider_request_id IS NOT NULL)
  OR (source_kind = 'LOCAL_JOB' AND source_job_attempt_id IS NOT NULL
    AND source_generation_job_id IS NOT NULL
    AND provider_configuration_id IS NULL AND provider_request_id IS NULL)
  OR (source_kind = 'UPLOAD' AND source_job_attempt_id IS NULL
    AND source_generation_job_id IS NULL
    AND provider_configuration_id IS NULL AND provider_request_id IS NULL)
  OR (source_kind = 'DUBBING' AND kind = 'AUDIO'
    AND source_job_attempt_id IS NULL AND source_generation_job_id IS NULL
    AND provider_configuration_id IS NULL AND provider_request_id IS NULL)
);
CREATE TABLE dubbing_character_voice (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  project_id uuid NOT NULL,
  character_id text NOT NULL CHECK (
    character_id = 'narrator'
    OR character_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
  ),
  engine text NOT NULL CHECK (engine IN ('kokoro', 'bailian')),
  model text NOT NULL CHECK (length(model) BETWEEN 1 AND 80),
  voice_id text NOT NULL CHECK (length(voice_id) BETWEEN 1 AND 64),
  speed double precision NOT NULL CHECK (speed >= 0.7 AND speed <= 1.4),
  instruction text NOT NULL DEFAULT '' CHECK (length(instruction) <= 500),
  locked boolean NOT NULL,
  row_version integer NOT NULL DEFAULT 1 CHECK (row_version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, project_id, character_id),
  FOREIGN KEY (project_id, workspace_id) REFERENCES project(id, workspace_id)
);

CREATE TABLE dubbing_recording (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  project_id uuid NOT NULL,
  asset_id uuid NOT NULL,
  episode_id text NOT NULL CHECK (length(episode_id) BETWEEN 1 AND 80),
  shot_id text NOT NULL CHECK (length(shot_id) BETWEEN 1 AND 80),
  line_id text NOT NULL CHECK (length(line_id) BETWEEN 1 AND 512),
  character_id text NOT NULL CHECK (length(character_id) BETWEEN 1 AND 80),
  engine text NOT NULL CHECK (engine IN ('kokoro', 'bailian', 'import')),
  model text NOT NULL CHECK (length(model) BETWEEN 1 AND 80),
  voice_id text NOT NULL CHECK (length(voice_id) BETWEEN 1 AND 64),
  adopted boolean NOT NULL,
  duration_ms integer NOT NULL CHECK (duration_ms > 0),
  speech_key uuid UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, project_id, workspace_id),
  FOREIGN KEY (project_id, workspace_id) REFERENCES project(id, workspace_id),
  FOREIGN KEY (asset_id, project_id, workspace_id) REFERENCES asset(id, project_id, workspace_id)
);
CREATE INDEX dubbing_recording_line_idx ON dubbing_recording (workspace_id, project_id, line_id, created_at DESC);
CREATE UNIQUE INDEX dubbing_recording_one_adopted
  ON dubbing_recording (workspace_id, project_id, line_id) WHERE adopted;

CREATE TABLE dubbing_task (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL,
  project_id uuid NOT NULL,
  idempotency_key uuid NOT NULL,
  engine text NOT NULL CHECK (engine IN ('kokoro', 'bailian')),
  model text NOT NULL CHECK (length(model) BETWEEN 1 AND 80),
  status text NOT NULL CHECK (status IN ('queued', 'running', 'done', 'partial', 'cancelled', 'failed')),
  lease_expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, project_id, idempotency_key),
  UNIQUE (id, project_id, workspace_id),
  FOREIGN KEY (project_id, workspace_id) REFERENCES project(id, workspace_id)
);

CREATE TABLE dubbing_task_line (
  task_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  project_id uuid NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal BETWEEN 1 AND 40),
  line_id text NOT NULL CHECK (length(line_id) BETWEEN 1 AND 512),
  line_text text NOT NULL CHECK (length(line_text) BETWEEN 1 AND 160),
  voice_id text NOT NULL CHECK (length(voice_id) BETWEEN 1 AND 64),
  speed double precision NOT NULL CHECK (speed >= 0.7 AND speed <= 1.4),
  instruction text NOT NULL DEFAULT '' CHECK (length(instruction) <= 500),
  character_id text NOT NULL CHECK (length(character_id) BETWEEN 1 AND 80),
  episode_id text NOT NULL CHECK (length(episode_id) BETWEEN 1 AND 80),
  shot_id text NOT NULL CHECK (length(shot_id) BETWEEN 1 AND 80),
  speech_key uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'done', 'failed', 'skipped')),
  billing text NOT NULL DEFAULT 'open' CHECK (billing IN ('open', 'submitted', 'unarchived')),
  error text CHECK (error IS NULL OR length(error) <= 400),
  recording_id uuid,
  PRIMARY KEY (task_id, ordinal),
  FOREIGN KEY (task_id, project_id, workspace_id) REFERENCES dubbing_task(id, project_id, workspace_id),
  FOREIGN KEY (recording_id, project_id, workspace_id) REFERENCES dubbing_recording(id, project_id, workspace_id),
  UNIQUE (speech_key)
);

CREATE TABLE dubbing_unreferenced_object (
  workspace_id uuid NOT NULL,
  project_id uuid NOT NULL,
  object_key text NOT NULL,
  checksum_sha256 text NOT NULL CHECK (checksum_sha256 ~ '^[0-9a-f]{64}$'),
  byte_size bigint NOT NULL CHECK (byte_size > 0),
  speech_key uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, object_key),
  FOREIGN KEY (project_id, workspace_id) REFERENCES project(id, workspace_id)
);

CREATE FUNCTION dubbing_guard_task_status() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
    (OLD.status = 'queued' AND NEW.status IN ('running', 'cancelled'))
    OR (OLD.status = 'running' AND NEW.status IN ('done', 'partial', 'cancelled', 'failed'))
    OR (OLD.status IN ('partial', 'failed', 'cancelled') AND NEW.status IN ('queued', 'running'))
  ) THEN
    RAISE EXCEPTION 'invalid dubbing task transition';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER dubbing_task_status_guard
BEFORE UPDATE ON dubbing_task
FOR EACH ROW EXECUTE FUNCTION dubbing_guard_task_status();

CREATE FUNCTION dubbing_guard_line_status() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
    (OLD.status = 'pending' AND NEW.status IN ('done', 'failed', 'skipped'))
    OR (OLD.status = 'failed' AND NEW.status = 'pending')
  ) THEN
    RAISE EXCEPTION 'invalid dubbing line transition';
  END IF;
  -- Only a failed, unbilled attempt can prepare a new reservation for retry.
  IF OLD.speech_key IS DISTINCT FROM NEW.speech_key AND NOT (
    OLD.status = 'pending' AND NEW.status = 'failed' AND OLD.billing = 'open' AND NEW.billing = 'open'
  ) THEN
    RAISE EXCEPTION 'dubbing speech key is frozen';
  END IF;
  IF OLD.line_id IS DISTINCT FROM NEW.line_id
     OR OLD.line_text IS DISTINCT FROM NEW.line_text OR OLD.voice_id IS DISTINCT FROM NEW.voice_id
     OR OLD.speed IS DISTINCT FROM NEW.speed OR OLD.instruction IS DISTINCT FROM NEW.instruction THEN
    RAISE EXCEPTION 'dubbing line input is frozen';
  END IF;
  IF OLD.billing IS DISTINCT FROM NEW.billing AND NOT (
    (OLD.billing = 'open' AND NEW.billing IN ('submitted', 'unarchived'))
    OR (OLD.billing = 'submitted' AND NEW.billing = 'unarchived')
  ) THEN
    RAISE EXCEPTION 'invalid dubbing billing transition';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER dubbing_task_line_guard
BEFORE UPDATE ON dubbing_task_line
FOR EACH ROW EXECUTE FUNCTION dubbing_guard_line_status();
