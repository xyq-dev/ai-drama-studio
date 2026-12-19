-- Additive. Never grant access through the general asset table. An automatic writer
-- revision gets a new board identity; old images and operation receipts stay associated
-- with their original source. Rollback is application-only.
CREATE TABLE frame_board (
  id text PRIMARY KEY CHECK (id ~ '^[a-f0-9]{64}$'),
  workspace_id uuid NOT NULL,
  owner_account_id uuid NOT NULL,
  project_id uuid NOT NULL,
  run_id uuid NOT NULL,
  episode_no smallint NOT NULL CHECK (episode_no BETWEEN 1 AND 6),
  revision integer NOT NULL DEFAULT 0 CHECK (revision >= 0),
  snapshot jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, workspace_id, project_id, owner_account_id),
  FOREIGN KEY (project_id, workspace_id) REFERENCES project(id, workspace_id),
  FOREIGN KEY (owner_account_id, workspace_id) REFERENCES creator_account(id, workspace_id),
  FOREIGN KEY (run_id, workspace_id) REFERENCES auto_creation_run(id, workspace_id)
);
COMMENT ON TABLE frame_board IS 'ads.frame-board.v1';

CREATE TABLE frame_board_history (
  board_id text NOT NULL REFERENCES frame_board(id),
  revision integer NOT NULL,
  actor_id text NOT NULL,
  action text NOT NULL,
  change jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (board_id, revision)
);

CREATE TABLE frame_image (
  id uuid PRIMARY KEY,
  board_id text NOT NULL,
  workspace_id uuid NOT NULL,
  owner_account_id uuid NOT NULL,
  project_id uuid NOT NULL,
  target_id text NOT NULL,
  source text NOT NULL CHECK (source IN ('upload','generated')),
  mime_type text NOT NULL CHECK (mime_type IN ('image/png','image/jpeg')),
  byte_size integer NOT NULL CHECK (byte_size BETWEEN 1 AND 8388608),
  checksum text NOT NULL CHECK (checksum ~ '^[a-f0-9]{64}$'),
  grant_ids uuid[] NOT NULL,
  actor_bindings jsonb NOT NULL CHECK (jsonb_typeof(actor_bindings)='array'),
  ever_adopted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (board_id,workspace_id,project_id,owner_account_id)
    REFERENCES frame_board(id,workspace_id,project_id,owner_account_id)
);
CREATE INDEX frame_image_private_digest ON frame_image(workspace_id,owner_account_id,checksum) WHERE cardinality(grant_ids)>0;
CREATE INDEX frame_image_rights ON frame_image(workspace_id,project_id,owner_account_id) WHERE cardinality(grant_ids)>0;

-- One row per provider exchange. Reservations are committed before the external
-- call. Uncertain submissions cannot be sent again with a new idempotency key.
CREATE TABLE frame_call (
  id uuid PRIMARY KEY,
  board_id text NOT NULL REFERENCES frame_board(id),
  request_key uuid NOT NULL,
  request_hash text NOT NULL,
  quote_hash text NOT NULL,
  target_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('image','vision')),
  price numeric(18,8) NOT NULL CHECK (price > 0),
  model text NOT NULL,
  provider text NOT NULL,
  config_version text NOT NULL,
  input_hash text NOT NULL,
  grant_ids uuid[] NOT NULL,
  status text NOT NULL CHECK (status IN ('reserved','submitted','succeeded','unknown','unsent','rejected')),
  provider_request_id text,
  message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (board_id,request_key,target_id)
);
CREATE UNIQUE INDEX frame_call_pending ON frame_call(board_id,target_id)
  WHERE status IN ('reserved','submitted','unknown');
