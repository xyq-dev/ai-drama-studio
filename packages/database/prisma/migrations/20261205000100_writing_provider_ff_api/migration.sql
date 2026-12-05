-- Widen only the two existing, validated provider lists. Preserve the optional
-- Bailian state. The old Bailian draft cannot follow this migration unchanged.
-- No row is rewritten. Each new CHECK scans its table under ACCESS EXCLUSIVE.
-- Run in the migration runner's single transaction. Do not wait on active writers.
LOCK TABLE title_writing_run, title_writing_call IN ACCESS EXCLUSIVE MODE NOWAIT;

DO $$
DECLARE
  target text;
  names text[];
  predicate text;
  validated boolean;
  previous text;
  providers text[];
  original constant text := $list$(provider_key = ANY (ARRAY['qwen'::text, 'openai'::text, 'deepseek'::text, 'anthropic'::text]))$list$;
  with_bailian constant text := $list$(provider_key = ANY (ARRAY['qwen'::text, 'openai'::text, 'deepseek'::text, 'anthropic'::text, 'bailian'::text]))$list$;
BEGIN
  FOREACH target IN ARRAY ARRAY['title_writing_run', 'title_writing_call'] LOOP
    SELECT array_agg(c.conname), min(pg_get_expr(c.conbin, c.conrelid)), bool_and(c.convalidated)
      INTO names, predicate, validated
      FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
      WHERE c.conrelid = target::regclass AND c.contype = 'c' AND a.attname = 'provider_key';
    IF cardinality(names) IS DISTINCT FROM 1 OR validated IS NOT TRUE
        OR predicate NOT IN (original, with_bailian)
        OR (previous IS NOT NULL AND previous <> predicate) THEN
      RAISE EXCEPTION 'unexpected provider_key CHECK on %', target;
    END IF;
    previous := predicate;
    providers := ARRAY['qwen', 'openai', 'deepseek', 'anthropic'];
    IF predicate = with_bailian THEN providers := array_append(providers, 'bailian'); END IF;
    providers := array_append(providers, 'ff-api');
    EXECUTE format('ALTER TABLE %I DROP CONSTRAINT %I, ADD CONSTRAINT %I CHECK (provider_key IN (%s))',
                   target, names[1], names[1],
                   (SELECT string_agg(quote_literal(key), ', ') FROM unnest(providers) AS p(key)));
  END LOOP;
END $$;
