-- The guarded runner holds this lock and writes the ledger in the same transaction.
LOCK TABLE auto_creation_run IN ACCESS EXCLUSIVE MODE NOWAIT;

DO $$
BEGIN
  -- Fail closed if the legacy cap or usage counter has drifted, including extra checks.
  IF (SELECT count(*) FROM pg_attribute
       WHERE attrelid = 'auto_creation_run'::regclass AND NOT attisdropped AND attnotnull
         AND ((attname IN ('call_cap', 'calls_used') AND atttypid = 'integer'::regtype)
              OR (attname = 'input_json' AND atttypid = 'jsonb'::regtype))) <> 3
  OR (SELECT array_agg(c.conname::text || ':' || pg_get_expr(c.conbin, c.conrelid) ORDER BY c.conname COLLATE "C")
        FROM pg_constraint c
       WHERE c.conrelid = 'auto_creation_run'::regclass AND c.contype = 'c'
         AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
                       AND a.attname IN ('call_cap', 'calls_used')))
     IS DISTINCT FROM ARRAY[
       'auto_creation_run_call_cap_check:((call_cap >= 1) AND (call_cap <= 60))',
       'auto_creation_run_check:((calls_used >= 0) AND (calls_used <= call_cap))'
     ]
  OR EXISTS (SELECT 1 FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
              WHERE c.conrelid = 'auto_creation_run'::regclass AND c.contype = 'c' AND NOT c.convalidated
                AND a.attname IN ('call_cap', 'calls_used'))
  THEN
    RAISE EXCEPTION 'unexpected automatic creation call budget checks';
  END IF;
END $$;

-- An omitted or unknown prompt version always keeps the old numeric contract.
-- Require an explicit JSON null for uncapped V24 runs, never a missing key.
ALTER TABLE auto_creation_run
  ALTER COLUMN call_cap DROP NOT NULL,
  DROP CONSTRAINT auto_creation_run_call_cap_check,
  DROP CONSTRAINT auto_creation_run_check,
  ADD CONSTRAINT auto_creation_run_call_cap_check CHECK (
    CASE WHEN input_json ->> 'promptVersion' = 'ads.auto-creation.prompt.v24'
      THEN (call_cap IS NULL OR call_cap > 0) AND input_json @> jsonb_build_object('callBudget', call_cap)
      ELSE call_cap IS NOT NULL AND call_cap BETWEEN 1 AND 60
    END
  ),
  ADD CONSTRAINT auto_creation_run_calls_used_check CHECK (
    calls_used >= 0 AND (call_cap IS NULL OR calls_used <= call_cap)
  );
