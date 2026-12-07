-- Independent external-video upload journal; no changes to legacy image sessions or provider receipts.
CREATE TABLE film_media_upload (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL,
  project_id uuid NOT NULL,
  run_id uuid NOT NULL,
  actor_id text NOT NULL CHECK (length(actor_id) BETWEEN 1 AND 200),
  idempotency_key text NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 200),
  input_hash text NOT NULL CHECK (input_hash ~ '^[a-f0-9]{64}$'),
  row_version integer NOT NULL CHECK (row_version>0),
  snapshot jsonb NOT NULL CHECK (jsonb_typeof(snapshot)='object' AND octet_length(snapshot::text)<=65536
    AND snapshot->>'id'=id::text AND snapshot->>'workspaceId'=workspace_id::text
    AND snapshot->>'projectId'=project_id::text AND snapshot->>'runId'=run_id::text
    AND snapshot->>'actorId'=actor_id AND snapshot->>'inputHash'=input_hash
    AND (snapshot->>'rowVersion')::integer=row_version
    AND (snapshot->>'byteSize')::bigint BETWEEN 1 AND 536870912
    AND snapshot->>'state' IN ('CREATED','UPLOADING','UPLOADED','VALIDATING','READY','STALE','FAILED')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(workspace_id,run_id,actor_id,idempotency_key),
  FOREIGN KEY(run_id,project_id,workspace_id) REFERENCES film_production_run(id,project_id,workspace_id)
);
CREATE INDEX film_media_upload_run_idx ON film_media_upload(workspace_id,project_id,run_id,created_at DESC);
CREATE FUNCTION film_media_upload_identity_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
    OR NEW.project_id IS DISTINCT FROM OLD.project_id OR NEW.run_id IS DISTINCT FROM OLD.run_id
    OR NEW.actor_id IS DISTINCT FROM OLD.actor_id OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
    OR NEW.input_hash IS DISTINCT FROM OLD.input_hash OR NEW.row_version<>OLD.row_version+1
    OR (NEW.snapshot-'state'-'receivedBytes'-'error'-'probe'-'videoArtifactId'-'checksumSha256'-'uploadPath'-'leaseUntil'-'rowVersion')
      IS DISTINCT FROM (OLD.snapshot-'state'-'receivedBytes'-'error'-'probe'-'videoArtifactId'-'checksumSha256'-'uploadPath'-'leaseUntil'-'rowVersion') THEN
    RAISE EXCEPTION 'film upload identity is immutable';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER film_media_upload_identity BEFORE UPDATE ON film_media_upload FOR EACH ROW EXECUTE FUNCTION film_media_upload_identity_guard();
COMMENT ON TABLE film_media_upload IS 'ads.film-media-upload.v1';
