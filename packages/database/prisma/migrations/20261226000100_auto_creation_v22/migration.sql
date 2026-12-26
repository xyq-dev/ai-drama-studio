-- Complete the third revision and its review under the existing per-run call cap.
-- The guarded runner wraps both checks and the ledger write in one transaction.
LOCK TABLE auto_creation_run, auto_creation_stage IN ACCESS EXCLUSIVE MODE NOWAIT;

DO $$
BEGIN
  -- Refuse drift, including extra checks which could still forbid round three.
  IF (SELECT array_agg(c.conname::text || ':' || pg_get_expr(c.conbin, c.conrelid) ORDER BY c.conname COLLATE "C")
        FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
       WHERE c.conrelid = 'auto_creation_run'::regclass AND c.contype = 'c' AND a.attname = 'revision_rounds_used')
     IS DISTINCT FROM ARRAY['auto_creation_run_revision_rounds_used_check:((revision_rounds_used >= 0) AND (revision_rounds_used <= 2))']
  OR (SELECT array_agg(c.conname::text || ':' || pg_get_expr(c.conbin, c.conrelid) ORDER BY c.conname COLLATE "C")
        FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
       WHERE c.conrelid = 'auto_creation_stage'::regclass AND c.contype = 'c' AND a.attname = 'stage_key')
     IS DISTINCT FROM ARRAY[
       $expected$auto_creation_stage_check2:((script_save IS NULL) = (stage_key !~ '^episode:'::text))$expected$,
       $expected$auto_creation_stage_stage_key_check:(stage_key ~ '^(sources|research|directions|bible|outline|episode:[1-6]|review:[1-3]|revise:[1-2]:episode:[1-6])$'::text)$expected$
     ]
  OR EXISTS (SELECT 1 FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
              WHERE c.contype = 'c' AND NOT c.convalidated AND (
                 (c.conrelid = 'auto_creation_run'::regclass AND a.attname = 'revision_rounds_used')
                 OR (c.conrelid = 'auto_creation_stage'::regclass AND a.attname = 'stage_key')))
  THEN
    RAISE EXCEPTION 'unexpected automatic creation revision checks';
  END IF;
END $$;

ALTER TABLE auto_creation_run
  DROP CONSTRAINT auto_creation_run_revision_rounds_used_check,
  ADD CONSTRAINT auto_creation_run_revision_rounds_used_check CHECK (revision_rounds_used BETWEEN 0 AND 3);

ALTER TABLE auto_creation_stage
  DROP CONSTRAINT auto_creation_stage_stage_key_check,
  ADD CONSTRAINT auto_creation_stage_stage_key_check
    CHECK (stage_key ~ '^(sources|research|directions|bible|outline|episode:[1-6]|review:[1-4]|revise:[1-3]:episode:[1-6])$');
