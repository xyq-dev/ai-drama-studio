-- Not applied by the migrator. Asset rows cannot be deleted. Dropping these tables removes
-- bindings, versions, tasks and the orphan list. WAV objects remain in the bucket.
-- The DUBBING source check is restored only when no such asset row exists.
DROP TABLE IF EXISTS dubbing_unreferenced_object;
DROP TABLE IF EXISTS dubbing_task_line;
DROP TABLE IF EXISTS dubbing_task;
DROP TABLE IF EXISTS dubbing_recording;
DROP TABLE IF EXISTS dubbing_character_voice;
DROP FUNCTION IF EXISTS dubbing_guard_task_status();
DROP FUNCTION IF EXISTS dubbing_guard_line_status();

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM asset WHERE source_kind = 'DUBBING') THEN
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
    );
  END IF;
END $$;
