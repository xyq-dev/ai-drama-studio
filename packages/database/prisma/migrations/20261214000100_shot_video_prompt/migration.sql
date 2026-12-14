-- Independent video prompt for one shot revision.
-- Additive. Does not change shot_revision or any existing prompt text.
-- A missing row means the video prompt is not generated yet.
-- No down migration. Do not drop this table if it already holds user prompts.

CREATE TABLE shot_video_prompt (
  shot_revision_id uuid PRIMARY KEY REFERENCES shot_revision(id),
  workspace_id uuid NOT NULL,
  project_id uuid NOT NULL,
  prompt text NOT NULL CHECK (char_length(prompt) BETWEEN 1 AND 4000),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX shot_video_prompt_project_idx ON shot_video_prompt (workspace_id, project_id);
