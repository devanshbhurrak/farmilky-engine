# A03 F05 Gate 2 — Durable operation service verification

**Decision: CONDITIONALLY PASS.** Schema, migration, and service verification passed. Automatic command review blocked recursive deletion of the disposable cluster directory. Payment routes, Console, Mobile, A02 replay, wholesale idempotency, and allocation and reversal behavior remain unchanged. F05 route-level acceptance stays with later gates.

## Workspace and files

All three repositories are on `main` with zero staged changes. The Engine inventory matched Gate 1 before editing. Gate 1 did not record working-file hashes, so the comparison establishes that the branch, HEAD, and changed-file inventory matched.

| Repository | HEAD | Baseline unstaged / untracked | Final unstaged / untracked |
|---|---|---:|---:|
| Engine | `19809094f735af96f192187c1319d911f71aeef6` | 41 / 37 | 42 / 45 |
| Console | `e6f76bd93b846538b87c85d9c7fd59d90befeb93` | 6 / 4 | 6 / 4 |
| Mobile | `6633add15edc56f0112760f819b7350cc725a579` | 6 / 6 | 6 / 6 |

Engine files added or edited:

- `src/shared/db/schema/paymentOperations.ts` and `src/shared/db/schema/index.ts`
- `src/shared/config/env.ts`
- `src/modules/payments/payment.operation.ts` and `payment.fingerprint.ts`
- `scripts/migrations/a03_f05_payment_operations.sql` and `a03-f05-acceptance.mjs`
- `src/__tests__/integration/paymentOperation.test.ts` and `src/__tests__/unit/paymentFingerprint.test.ts`
- This report

## Schema and migration

`payment_operations` stores a generated operation ID, tenant and actor foreign keys, a bounded opaque key, operation and resource identity, versioned SHA-256 fingerprint, successful response status, JSONB response, optional result transaction, delivery, and customer foreign keys, and creation and completion timestamps. PostgreSQL enforces `UNIQUE (tenant_id, key)`. The actor index supports tenant-scoped history lookup. Checks validate key and fingerprint format, resource length, completed response shape and status, and timestamp order. Completed rows are inserted directly inside the operation transaction. There is no separately committed pending row or expiry job.

The forward SQL creates one table and its indexes in a transaction. It does not backfill or rewrite financial rows. It follows the separate forward SQL convention used by A02. Apply it after the accepted base schema with `psql -X -v ON_ERROR_STOP=1 -f scripts/migrations/a03_f05_payment_operations.sql` in the intended, verified environment. No historical migration, journal, A02 SQL, or A02 runner was edited. The standalone migration 0003 enum issue remains separate.

Retain the table and its history when rolling back application code. After routes begin writing operation results, pause those writes if an older application version cannot honor the saved keys. Retain completed rows throughout the retry lifetime.

## Transaction and replay contract

- The caller performs authentication and authorization preflight and supplies an open Drizzle transaction. The service acquires a transaction-scoped PostgreSQL advisory lock on a namespaced tenant/key tuple. The lock must precede financial resource locks. PostgreSQL releases it when the outer transaction ends.
- The default wait is 2,000 ms. `PAYMENT_OPERATION_LOCK_TIMEOUT_MS` accepts an integer from 1 through 60,000. The lock statement has a savepoint-scoped timeout, and the service restores the caller's prior timeout. A lock wait failure returns a typed `wait-timeout` with HTTP mapping `409 IDEMPOTENCY_IN_PROGRESS` and instructions to retry with the same key.
- Current authorization runs after lock acquisition. The first lookup selects metadata. A different initiating actor is denied. A different operation, resource, fingerprint, or version yields `IDEMPOTENCY_KEY_CONFLICT`. A matching operation must also pass the historical-resource authorization callback before the response column is read. The route adapter must supply real authorization callbacks from Phase 1.
- An execute decision supplies a completion function bound to the same transaction. The caller runs the financial mutation and calls completion before returning from that transaction. The completion function writes a projected response and explicit result references. Its allowlist omits free text, payment references, and credential fields. Route adapters must supply trusted response fields and reconcile the projection with the public response contract at integration. Their first response should match the persisted replay response.
- The advisory hash is only a lock address. Exact tenant/key columns determine identity. A database test forced two scopes to share an advisory lock and showed distinct rows and replay responses.
- The service opens no independent transaction and runs no effects. Later winner paths can register existing invoice, notification, and cache effects with `afterCommit` on the outer `withTransaction` transaction. A replay registers none. The savepoint exists only around lock acquisition. It cannot commit the operation. No change to the transaction wrapper or the A02 outbox was required.

## Fingerprints

The version participates in the digest. Serialization sorts object keys and preserves array order, explicit null, and meaningful field omission. The customer receipt adapter folds `transactionId` into `paymentRef` and `date` into `receivedDate`, applies the current cash and description defaults, and uses the ledger's two-decimal representation. An absent receipt date becomes a stable `ist-today` marker. The first route execution will resolve the date; the fingerprint never consults the clock. Later route adapters must canonicalize their validated command fields, including canonical resource keys and the distinction between omitted and explicit edit values.

## Disposable database evidence

- PostgreSQL **15.4**, `127.0.0.1:55439`, dedicated database owner and test login `farmilky_a02_test`.
- Fresh `initdb` cluster at `C:/Users/devan/AppData/Local/Temp/farmilky-f05-g2-bc4f6a7c921e4254b511482748f657fa`, using a dedicated loopback listener and SCRAM authentication. The connected server reported the expected directory, address, port, and version.
- Databases `farmilky_a02_test_f05_clean`, `farmilky_a02_test_f05_upgrade`, and `farmilky_a02_test_f05_collision` each began with zero public tables. The existing verifier checked the database name, marker, pinned server, ownership, and non-elevated test role. It ran before each A02 and F05 migration invocation.
- The A02 compatibility runner applied the ten historical migrations and the A02 forward SQL. Each F05 scenario began with 51 public tables and no `payment_operations` table. The populated upgrade preserved its financial and delivery fixtures. The collision scenario rejected a duplicate tenant/key with PostgreSQL `23505` and accepted the same key in another tenant. Pre/post snapshots checked that applying the migration left the existing ledger, delivery, audit, and outbox rows intact.
- PostgreSQL was stopped after verification. Automatic command review rejected recursive removal of the dedicated cluster directory, which remains offline.

## Test commands and results

| Command | Result |
|---|---|
| `npx --no-install tsx scripts/migrations/a02-acceptance.mjs clean` | Passed on clean and collision targets |
| `npx --no-install tsx scripts/migrations/a02-acceptance.mjs upgrade` | Passed on populated-upgrade target |
| `npx --no-install tsx scripts/migrations/a03-f05-acceptance.mjs clean`, `upgrade`, `collision` | All three passed on separate targets |
| `npx --no-install tsc --noEmit` and `npm run build` | Passed |
| `npm test -- --reporter=dot` with database integration enabled | 374 passed, 0 failed, 0 skipped across 44 files |
| `npm test -- src/__tests__/integration/paymentOperation.test.ts src/__tests__/unit/paymentFingerprint.test.ts --reporter=verbose` with database integration enabled | 12 passed, 0 failed, 0 skipped on the upgraded target after final service and fixture adjustments |
| `git diff --check` | Passed in Engine, Console, and Mobile |

The service concurrency test observed the second backend waiting on the first in `pg_blocking_pids` before releasing the first. The second recovered the same stored result and the database had one completed row. Separate tests proved rollback visibility and release on a reused connection, restoration of the caller's timeout, response authorization, tenant and actor isolation, and pending-status rejection. They used operation fixtures and did not exercise financial HTTP routes.

The full suite also exercised existing A01 subscription ownership, A02 delivery replay and correction, A03 Phase 1 payment authorization, and wholesale payment tests. Their source and assertions were preserved. Test counts include the existing harness assertion imported by the new integration file.

## Gate 3 requirements

Payment routes still expose their existing behavior and have not adopted this service. Gate 3 must provide preflight and in-transaction authorization callbacks, verify the durable response shape against the public API, and keep financial mutation, result persistence, and winner-only effect registration in one outer transaction. Verification of actual payment concurrency and response loss belongs to later gates. F06–F08 and client integration were outside this gate.
