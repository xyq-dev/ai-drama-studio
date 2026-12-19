-- Additive. Requires creator_account_plan and auto_creation. No backfill or public asset records.
-- A file can be used as either a portrait or a private proof, never both. Each actor is an
-- immutable, ordered photo set. Replacing any photo means submitting a new set for review.
CREATE TABLE casting_file (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  owner_account_id uuid NOT NULL,
  purpose text NOT NULL CHECK (purpose IN ('photo','proof')),
  mime_type text NOT NULL CHECK (mime_type IN ('image/jpeg','image/png')),
  digest text NOT NULL CHECK (digest ~ '^[a-f0-9]{64}$'),
  content bytea NOT NULL CHECK (octet_length(content) BETWEEN 1 AND 4194304),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id,owner_account_id,id,purpose),
  UNIQUE (workspace_id,owner_account_id,purpose,digest),
  FOREIGN KEY (owner_account_id,workspace_id) REFERENCES creator_account(id,workspace_id)
);

CREATE TABLE casting_actor (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  owner_account_id uuid NOT NULL,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 64),
  photo_kind text NOT NULL DEFAULT 'photo' CHECK (photo_kind='photo'),
  main_photo uuid NOT NULL,
  angle_photo uuid,
  profile_photo uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (profile_photo IS NULL OR angle_photo IS NOT NULL),
  CHECK (main_photo<>angle_photo AND main_photo<>profile_photo AND angle_photo<>profile_photo),
  UNIQUE (workspace_id,owner_account_id,id),
  FOREIGN KEY (workspace_id,owner_account_id,main_photo,photo_kind) REFERENCES casting_file(workspace_id,owner_account_id,id,purpose),
  FOREIGN KEY (workspace_id,owner_account_id,angle_photo,photo_kind) REFERENCES casting_file(workspace_id,owner_account_id,id,purpose),
  FOREIGN KEY (workspace_id,owner_account_id,profile_photo,photo_kind) REFERENCES casting_file(workspace_id,owner_account_id,id,purpose)
);

-- All decisions concern this precise project, immutable photo set, processing route and evidence.
-- A replacement grant does not change what earlier generated images were licensed under.
CREATE TABLE casting_grant (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  owner_account_id uuid NOT NULL,
  project_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  proof_kind text NOT NULL DEFAULT 'proof' CHECK (proof_kind='proof'),
  portrait_proof_id uuid NOT NULL,
  photo_proof_id uuid NOT NULL,
  uses text[] NOT NULL CHECK ('image'=ANY(uses) AND uses <@ ARRAY['image','video','commercial']::text[] AND cardinality(uses) BETWEEN 1 AND 3),
  consent_version text NOT NULL CHECK (consent_version='bailian-beijing-v1'),
  expires_on date NOT NULL,
  submitted_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','revoked')),
  reviewed_at timestamptz,
  reviewed_by uuid,
  review_reason text,
  revoked_at timestamptz,
  revoked_by uuid,
  revoke_reason text,
  CHECK ((status='revoked') = (revoked_at IS NOT NULL AND revoked_by IS NOT NULL AND revoke_reason IS NOT NULL)),
  CHECK (status NOT IN ('approved','rejected') OR (reviewed_at IS NOT NULL AND reviewed_by IS NOT NULL AND review_reason IS NOT NULL)),
  UNIQUE (workspace_id,owner_account_id,project_id,id),
  FOREIGN KEY (project_id,workspace_id) REFERENCES project(id,workspace_id),
  FOREIGN KEY (workspace_id,owner_account_id,actor_id) REFERENCES casting_actor(workspace_id,owner_account_id,id),
  FOREIGN KEY (workspace_id,owner_account_id,portrait_proof_id,proof_kind) REFERENCES casting_file(workspace_id,owner_account_id,id,purpose),
  FOREIGN KEY (workspace_id,owner_account_id,photo_proof_id,proof_kind) REFERENCES casting_file(workspace_id,owner_account_id,id,purpose)
);
CREATE INDEX casting_grant_review_idx ON casting_grant(workspace_id,status,submitted_at DESC);

CREATE TABLE casting_binding (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  owner_account_id uuid NOT NULL,
  project_id uuid NOT NULL,
  writing_run_id uuid NOT NULL,
  bible_hash text NOT NULL CHECK (bible_hash ~ '^[a-f0-9]{64}$'),
  character_id text NOT NULL CHECK (character_id ~ '^C[1-8]$'),
  grant_id uuid NOT NULL,
  bound_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz,
  FOREIGN KEY (workspace_id,owner_account_id,project_id,grant_id) REFERENCES casting_grant(workspace_id,owner_account_id,project_id,id),
  FOREIGN KEY (writing_run_id,workspace_id) REFERENCES auto_creation_run(id,workspace_id)
);
CREATE UNIQUE INDEX casting_active_role ON casting_binding(workspace_id,project_id,writing_run_id,character_id) WHERE ended_at IS NULL;
COMMENT ON TABLE casting_binding IS 'ads.casting.v1';
