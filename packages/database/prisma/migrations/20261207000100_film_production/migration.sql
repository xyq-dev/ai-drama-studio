-- Additive, independent film workflow aggregate. Existing approval and auto_creation contracts are unchanged.
CREATE TABLE film_production_run (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL,
  project_id uuid NOT NULL,
  actor_id text NOT NULL CHECK (length(actor_id) BETWEEN 1 AND 200),
  owner_account_id uuid,
  idempotency_key text NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 200),
  input_hash text NOT NULL CHECK (input_hash ~ '^[a-f0-9]{64}$'),
  state text NOT NULL CHECK (state IN ('READY','RUNNING','PAUSED','NEEDS_ATTENTION','WAITING_EXTERNAL_VIDEO','POSTPROCESSING','PREVIEW_READY','CANCELED','FAILED')),
  row_version integer NOT NULL DEFAULT 1 CHECK (row_version>0),
  generation integer NOT NULL DEFAULT 1 CHECK (generation>0),
  snapshot jsonb NOT NULL CHECK (jsonb_typeof(snapshot)='object' AND octet_length(snapshot::text)<=16777216
    AND snapshot ?& ARRAY['schema','id','workspaceId','projectId','actorId','ownerAccountId','input','inputHash','skillVersion','state','rowVersion','generation','stages','artifacts','calls','callsUsed','createdAt','leaseOwner','leaseUntil']
    AND snapshot->>'schema'='ads.film-production.v1' AND jsonb_typeof(snapshot->'artifacts')='array'
    AND jsonb_typeof(snapshot->'calls')='array'),
  lease_owner text,
  lease_until timestamptz,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  UNIQUE(workspace_id,actor_id,idempotency_key),
  UNIQUE(id,project_id,workspace_id),
  FOREIGN KEY(project_id,workspace_id) REFERENCES project(id,workspace_id),
  CHECK ((lease_owner IS NULL)=(lease_until IS NULL)),
  CHECK (snapshot->>'id'=id::text AND snapshot->>'workspaceId'=workspace_id::text AND snapshot->>'projectId'=project_id::text
    AND snapshot->>'state'=state AND (snapshot->>'rowVersion')::integer=row_version
    AND (snapshot->>'generation')::integer=generation AND snapshot->>'inputHash'=input_hash
    AND snapshot->>'actorId'=actor_id AND (snapshot->>'ownerAccountId')::uuid IS NOT DISTINCT FROM owner_account_id
    AND snapshot->>'leaseOwner' IS NOT DISTINCT FROM lease_owner AND (snapshot->>'leaseUntil')::timestamptz IS NOT DISTINCT FROM lease_until)
);
CREATE INDEX film_production_project_idx ON film_production_run(workspace_id,project_id,created_at DESC);
CREATE INDEX film_production_resume_idx ON film_production_run(state,lease_until,updated_at);
CREATE FUNCTION film_production_immutable_history() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE previous jsonb; current_item jsonb;
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'film production history cannot be deleted'; END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
    OR NEW.project_id IS DISTINCT FROM OLD.project_id OR NEW.actor_id IS DISTINCT FROM OLD.actor_id
    OR NEW.owner_account_id IS DISTINCT FROM OLD.owner_account_id OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
    OR NEW.input_hash IS DISTINCT FROM OLD.input_hash OR NEW.created_at IS DISTINCT FROM OLD.created_at
    OR NEW.snapshot->'input' IS DISTINCT FROM OLD.snapshot->'input'
    OR NEW.snapshot->'skillVersion' IS DISTINCT FROM OLD.snapshot->'skillVersion'
    OR NEW.row_version<>OLD.row_version+1 OR NEW.generation<OLD.generation THEN
    RAISE EXCEPTION 'film production identity and input are immutable';
  END IF;
  IF (SELECT count(*) FROM jsonb_array_elements(NEW.snapshot->'artifacts')) <>
     (SELECT count(DISTINCT value->>'id') FROM jsonb_array_elements(NEW.snapshot->'artifacts')) OR
     (SELECT count(*) FROM jsonb_array_elements(NEW.snapshot->'calls')) <>
     (SELECT count(DISTINCT value->>'id') FROM jsonb_array_elements(NEW.snapshot->'calls')) THEN
    RAISE EXCEPTION 'film artifact and request identities must be unique';
  END IF;
  FOR previous IN SELECT value FROM jsonb_array_elements(OLD.snapshot->'artifacts') LOOP
    SELECT value INTO current_item FROM jsonb_array_elements(NEW.snapshot->'artifacts') WHERE value->>'id'=previous->>'id';
    IF current_item IS NULL OR
      (current_item-'acceptance'-'current'-'stale'-'adoption'-'humanApproval') IS DISTINCT FROM (previous-'acceptance'-'current'-'stale'-'adoption'-'humanApproval') OR
      (previous->'adoption' IS DISTINCT FROM 'null'::jsonb AND current_item->'adoption' IS DISTINCT FROM previous->'adoption') OR
      (previous->'humanApproval' IS NOT NULL AND current_item->'humanApproval' IS DISTINCT FROM previous->'humanApproval') THEN
      RAISE EXCEPTION 'film artifact versions are immutable';
    END IF;
  END LOOP;
  FOR previous IN SELECT value FROM jsonb_array_elements(OLD.snapshot->'calls') LOOP
    SELECT value INTO current_item FROM jsonb_array_elements(NEW.snapshot->'calls') WHERE value->>'id'=previous->>'id';
    IF current_item IS NULL OR
      (current_item-'state'-'providerRequestId'-'checkpoint'-'errorCode'-'finishedAt'-'artifactIds') IS DISTINCT FROM
      (previous-'state'-'providerRequestId'-'checkpoint'-'errorCode'-'finishedAt'-'artifactIds') OR
      (jsonb_array_length(previous->'artifactIds')>0 AND current_item->'artifactIds' IS DISTINCT FROM previous->'artifactIds') OR
      (previous->>'providerRequestId' IS NOT NULL AND current_item->>'providerRequestId' IS DISTINCT FROM previous->>'providerRequestId') THEN
      RAISE EXCEPTION 'film provider request identity is immutable';
    END IF;
  END LOOP;
  RETURN NEW;
END $$;
CREATE TRIGGER film_production_history_guard BEFORE UPDATE OR DELETE ON film_production_run
  FOR EACH ROW EXECUTE FUNCTION film_production_immutable_history();
COMMENT ON TABLE film_production_run IS 'ads.film-production.v1';
