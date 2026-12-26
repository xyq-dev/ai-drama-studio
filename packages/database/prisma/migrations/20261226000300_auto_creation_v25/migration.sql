-- Validate the complete V24 budget contract under the same lock as the change.
LOCK TABLE auto_creation_run IN ACCESS EXCLUSIVE MODE NOWAIT;

DO $$
BEGIN
  IF (SELECT count(*) FROM pg_attribute
       WHERE attrelid = 'auto_creation_run'::regclass AND NOT attisdropped
         AND ((attname = 'call_cap' AND NOT attnotnull AND atttypid = 'integer'::regtype)
           OR (attname = 'calls_used' AND attnotnull AND atttypid = 'integer'::regtype)
           OR (attname = 'input_json' AND attnotnull AND atttypid = 'jsonb'::regtype))) <> 3
  OR (SELECT array_agg(c.conname::text || ':' ||
             btrim(regexp_replace(pg_get_expr(c.conbin, c.conrelid), '[[:space:]]+', ' ', 'g'))
             ORDER BY c.conname COLLATE "C")
        FROM pg_constraint c
       WHERE c.conrelid = 'auto_creation_run'::regclass AND c.contype = 'c'
         AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
                       AND a.attname IN ('call_cap', 'calls_used')))
     IS DISTINCT FROM ARRAY[
       $expr$auto_creation_run_call_cap_check:CASE WHEN ((input_json ->> 'promptVersion'::text) = 'ads.auto-creation.prompt.v24'::text) THEN (((call_cap IS NULL) OR (call_cap > 0)) AND (input_json @> jsonb_build_object('callBudget', call_cap))) ELSE ((call_cap IS NOT NULL) AND ((call_cap >= 1) AND (call_cap <= 60))) END$expr$,
       'auto_creation_run_calls_used_check:((calls_used >= 0) AND ((call_cap IS NULL) OR (calls_used <= call_cap)))'
     ]
  OR EXISTS (SELECT 1 FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
              WHERE c.conrelid = 'auto_creation_run'::regclass AND c.contype = 'c' AND NOT c.convalidated
                AND a.attname IN ('call_cap', 'calls_used'))
  THEN
    RAISE EXCEPTION 'unexpected V24 automatic creation call budget checks';
  END IF;
END $$;

-- Keep the usage check intact. Never infer the budget policy for future versions.
ALTER TABLE auto_creation_run
  DROP CONSTRAINT auto_creation_run_call_cap_check,
  ADD CONSTRAINT auto_creation_run_call_cap_check CHECK (
    CASE WHEN input_json ->> 'promptVersion' IN ('ads.auto-creation.prompt.v24', 'ads.auto-creation.prompt.v25')
      THEN (call_cap IS NULL OR call_cap > 0) AND input_json @> jsonb_build_object('callBudget', call_cap)
      ELSE call_cap IS NOT NULL AND call_cap BETWEEN 1 AND 60
    END
  );
