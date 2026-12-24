-- The guarded runner checks the Bailian migration and wraps both changes and
-- the ledger write in one transaction. Do not queue behind a running writer.
LOCK TABLE auto_creation_run, auto_creation_call IN ACCESS EXCLUSIVE MODE NOWAIT;

DO $$
DECLARE
  target text;
  names text[];
  predicate text;
  validated boolean;
  auto_original constant text := $list$(provider_key = ANY (ARRAY['openai'::text, 'anthropic'::text, 'deepseek'::text, 'bailian'::text]))$list$;
BEGIN
  FOREACH target IN ARRAY ARRAY['auto_creation_run', 'auto_creation_call'] LOOP
    SELECT array_agg(c.conname), min(pg_get_expr(c.conbin, c.conrelid)), bool_and(c.convalidated)
      INTO names, predicate, validated
      FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
      WHERE c.conrelid = target::regclass AND c.contype = 'c' AND a.attname = 'provider_key';
    IF cardinality(names) IS DISTINCT FROM 1 OR validated IS NOT TRUE OR predicate IS DISTINCT FROM auto_original THEN
      RAISE EXCEPTION 'unexpected provider_key CHECK on %', target;
    END IF;
    EXECUTE format(
      $check$ALTER TABLE %I DROP CONSTRAINT %I, ADD CONSTRAINT %I
        CHECK (provider_key IN ('openai', 'anthropic', 'deepseek', 'bailian', 'ff-api'))$check$,
      target, names[1], names[1]);
  END LOOP;
END $$;
