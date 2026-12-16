-- Apply only after the FF API and automatic creation migrations. A previously enabled
-- Bailian title channel already has its own exact CHECK and must retain every existing row.
-- The runner supplies one transaction. Each replacement validates its table, so drain
-- writers beforehand and refuse contention instead of queuing behind an active request.
LOCK TABLE title_writing_run, title_writing_call, auto_creation_run, auto_creation_call
  IN ACCESS EXCLUSIVE MODE NOWAIT;

DO $$
DECLARE
  target text;
  names text[];
  predicate text;
  validated boolean;
  title_check text;
  providers text[];
  title_original constant text := $list$(provider_key = ANY (ARRAY['qwen'::text, 'openai'::text, 'deepseek'::text, 'anthropic'::text, 'ff-api'::text]))$list$;
  title_legacy constant text := $list$(provider_key = ANY (ARRAY['qwen'::text, 'openai'::text, 'deepseek'::text, 'anthropic'::text, 'bailian'::text, 'ff-api'::text]))$list$;
  auto_original constant text := $list$(provider_key = ANY (ARRAY['openai'::text, 'anthropic'::text, 'deepseek'::text]))$list$;
BEGIN
  FOREACH target IN ARRAY ARRAY['title_writing_run', 'title_writing_call', 'auto_creation_run', 'auto_creation_call'] LOOP
    SELECT array_agg(c.conname), min(pg_get_expr(c.conbin, c.conrelid)), bool_and(c.convalidated)
      INTO names, predicate, validated
      FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
      WHERE c.conrelid = target::regclass AND c.contype = 'c' AND a.attname = 'provider_key';
    IF cardinality(names) IS DISTINCT FROM 1 OR validated IS NOT TRUE OR predicate IS NULL THEN
      RAISE EXCEPTION 'unexpected provider_key CHECK on %', target;
    END IF;

    IF target IN ('title_writing_run', 'title_writing_call') THEN
      IF predicate NOT IN (title_original, title_legacy) OR (title_check IS NOT NULL AND title_check <> predicate) THEN
        RAISE EXCEPTION 'unexpected provider_key CHECK on %', target;
      END IF;
      title_check := predicate;
      IF predicate = title_legacy THEN CONTINUE; END IF;
      providers := ARRAY['qwen', 'openai', 'deepseek', 'anthropic', 'bailian', 'ff-api'];
    ELSE
      IF predicate <> auto_original THEN
        RAISE EXCEPTION 'unexpected provider_key CHECK on %', target;
      END IF;
      providers := ARRAY['openai', 'anthropic', 'deepseek', 'bailian'];
    END IF;
    EXECUTE format('ALTER TABLE %I DROP CONSTRAINT %I, ADD CONSTRAINT %I CHECK (provider_key IN (%s))',
                   target, names[1], names[1],
                   (SELECT string_agg(quote_literal(key), ', ' ORDER BY n) FROM unnest(providers) WITH ORDINALITY AS p(key, n)));
  END LOOP;
END $$;
