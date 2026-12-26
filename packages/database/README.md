# @ai-drama/database

M1-B owns the durable PostgreSQL persistence/job core: Workspace/Project scope,
WorkflowRun/GenerationJob orchestration, attempts, leases, transactional dispatch
outbox + DomainEvent writes, API idempotency, provider-event deduplication, and cost
lineage.

The package includes a Prisma schema for the accepted M1-B model and a checked-in SQL
migration under `prisma/migrations`. Important database-only guarantees (CHECKs,
partial indexes, composite foreign keys, outbox identity triggers) remain explicit in
the migration even when Prisma cannot express them directly.

Commands:

```sh
DATABASE_URL=... pnpm --filter @ai-drama/database prisma:validate
DATABASE_URL=... pnpm --filter @ai-drama/database prisma:generate
DATABASE_URL=... pnpm --filter @ai-drama/database migrate
DATABASE_URL=... pnpm --filter @ai-drama/database integration
```

`migrate` takes one PostgreSQL connection for the advisory lock and all migration
transactions. Applied migration checksums are recorded and later edits are rejected.
The integration suite requires an isolated PostgreSQL database and resets its public
schema; never point it at production.

Key integrity rules in the migration:

- `workflow_run(project_id, created_at)` supports run history.
- `generation_job(state, next_run_at)` and the partial lease index support recovery.
- `dispatch_outbox(job_id, dispatch_seq)` makes dispatch generations unique.
- `job_attempt(generation_job_id, attempt_no)` makes attempts monotonic per job.
- ProviderEvent has an exact composite FK to the attempt/config/request tuple.
- CostLedger has composite FKs that keep project/job/attempt lineage consistent.
- Workspace-scoped parent/child relationships use composite foreign keys where needed.

### FF API automatic creation

FF API title writing and homepage automatic creation use separate tables. The latter
requires `20261224000100_auto_creation_ff_api` after `20261216000100_bailian_writing`.
Use an API version that accepts either provider list before applying the new migration.
DeepSeek and Bailian remain usable on the earlier schema. The guarded
`migrate --only 20261224000100_auto_creation_ff_api` checks its prerequisites,
locks `auto_creation_run` and `auto_creation_call` with NOWAIT, and replaces only
their validated provider checks in one transaction. Drain active writers first.
No history, title-writing tables, or credentials are changed. After migration,
use a compatible API for rollback as older builds expect the previous Bailian check.

### V22 automatic revisions

Before enabling V22, pause new automatic creation, drain existing runs and take
a verified backup. From the target release, after verifying the ledger, run
`pnpm --filter @ai-drama/database migrate -- --only 20261226000100_auto_creation_v22`.
The only prerequisites are the base seven migrations and
`20261019000100_auto_creation`. The provider checks are independent.

The guarded transaction locks `auto_creation_run` and `auto_creation_stage` with
`NOWAIT`, verifies the existing constraints, and expands the revision counter to
0–3 and the stage grammar to include revision 3 and review 4. It validates both
checks without changing historical rows, quotas, provider settings or the call
ledger. On lock contention or constraint drift, investigate before retrying.
Verify the recorded checksum, validated checks and V22 storage readiness before
reopening automatic creation. For application rollback leave the migration in
place. Keep V22 runs away from earlier executors, including paused runs that
could be resumed.

### V24 per-run call budgets

Pause automatic creation, drain active tasks, verify a backup and check the base
seven, automatic creation and V22 migration checksums. Run only
`pnpm --filter @ai-drama/database migrate -- --only 20261226000200_auto_creation_v24`
from the target release. The guarded transaction locks `auto_creation_run` with
`NOWAIT` and checks the old constraints before changing the budget columns.
Resolve drift or lock contention before retrying. Verify the new ledger entry,
both validated checks and the V24 release's `callBudgetStorageReady()` before
accepting V24 runs. For a V25 release continue with the next step.

A V24 budget must match the frozen input. An explicit JSON null means unlimited
calls per run. A positive integer still caps calls. Earlier versions retain the
original 1–60 range and their frozen numeric limits. The workspace quota,
active-run limit and usage ledger remain independent. Each correction reserves
and counts another call. No historical data is rewritten. For rollback keep
the migration and isolate all V24 runs, including resumable tasks, from older
executors which cannot read an unlimited budget.

### V25 per-run call budgets

Pause new runs and resumes, drain active runs, verify a backup and check the
V24 migration ledger and checksum. From the V25 release apply only
`pnpm --filter @ai-drama/database migrate -- --only 20261226000300_auto_creation_v25`.
The guarded transaction takes an exclusive `NOWAIT` lock on `auto_creation_run`
and requires both validated V24 budget checks. It replaces only
`auto_creation_run_call_cap_check`. Resolve drift or lock contention before retrying.

V24 and V25 require an explicit JSON `callBudget` matching the column, either
null or a positive integer. Missing and unknown prompt versions retain the
legacy 1–60 limit. Existing rows, usage checks, quota policies and the call
ledger are unchanged. A directions correction reserves a new attempt and counts
as another call.

Verify the V25 ledger checksum and both validated constraints. The V25
`callBudgetStorageReady()` must return true before reopening automatic creation.
The V24 release expects the previous constraint and will fail its readiness
check after migration. For a rollback leave the migration in place, keep
automatic creation paused and isolate V25 runs from older executors until a
compatible release is ready.
