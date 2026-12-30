# A03 F05 Gate 3 — Customer and standalone delivery collection

**Decision: PASS.** Both covered recording routes passed database-backed authorization, response equivalence, response-loss retry, rollback, and deterministic same-key contention checks. This decision covers Gate 3 only.

## Baseline and scope

Before editing, the branch, HEAD and changed-file inventories matched Gate 2. The Gate 2 schema, forward SQL, service, fingerprint helpers, and tests were inspected in place. The three repositories retain the same HEADs and existing work. Gates 4–6 were not started.

| Repository | Branch / HEAD | Baseline unstaged / untracked | Final unstaged / untracked | Staged |
|---|---|---:|---:|---:|
| Engine | `main` / `19809094f735af96f192187c1319d911f71aeef6` | 42 / 45 | 42 / 48 | 0 |
| Console | `main` / `e6f76bd93b846538b87c85d9c7fd59d90befeb93` | 6 / 4 | 6 / 4 | 0 |
| Mobile | `main` / `6633add15edc56f0112760f819b7350cc725a579` | 6 / 6 | 6 / 6 | 0 |

## Covered routes and contract

| Route | Existing service and effects | Keyed path |
|---|---|---|
| `POST /api/payments/admin/record` | `recordPaymentController` called `recordPayment`, which owns its transaction unless a caller supplies one. The receipt creates a customer credit, updates balance and numbering through the transaction service, and applies FIFO. The path refreshes invoices, enqueues the existing payment receipt notification, and invalidates the admin dashboard cache. | `customer.record`, bound to the customer ID and canonical receipt command. Calls the same write logic through `prepareCustomerReceipt`. Success is HTTP **201** with the public receipt in `data`. |
| `POST /api/deliveries/admin/:id/payment` | The delivery controller called `recordPaymentAgainstDelivery`. The scoped receipt uses targeted settlement and the existing optimistic status write. The service requests invoice refresh. | `delivery.collect`, bound to the delivery ID and the persisted customer relationship. Calls the same write logic through `prepareDeliveryCollection`. Success is HTTP **200** with `transaction`, `paymentStatus`, and `outstanding` in `data`. |

Both routes keep authentication, tenant context, validated input, and Phase 1 authorization preflight. Customer recording requires a current administrator and an active same-tenant customer. Standalone delivery collection requires the existing collection capability, current account and tenant, and authorized delivery assignment through A02. After acquiring the tenant/key lock, the Gate 2 adapter checks the same persisted resource and actor policy inside the transaction. It rechecks authorization before reading a matching saved response. The delivery ID determines the customer. A body-supplied customer identifier has no authority on that route.

The supplied header is opaque and case-sensitive. The Engine accepts 1–128 visible ASCII characters and rejects malformed supplied values with `400 INVALID_IDEMPOTENCY_KEY`. It does not generate a replacement key. A keyed request bypasses the eight-second body-hash cache. Unkeyed requests remain on the Phase 1 compatibility path and have no durable retry protection. Route-wide key enforcement requires the later client cutover.

Customer fingerprints normalize the payment reference and date aliases, cash and description defaults, amount precision, notes, and customer ID. Delivery fingerprints cover the delivery and its persisted customer, settled command amount precision, method, reference, date, description and notes. Missing receipt dates use the same stable default marker and resolve only during execution. The delivery description default uses a marker and the original delivery date.

## Response and transaction integrity

The completed result stores an explicit snapshot of public receipt identity, accounting and date fields. The delivery snapshot also stores the original status, outstanding amount, and date used to reconstruct the default description. Receipt references, notes and descriptions are reconstructed from the authorized request that matched the fingerprint and the saved date for the server-generated delivery default. The durable record does not copy the raw ORM row or those free-text and payment reference fields. The first keyed response and an authorized matching replay use the same projection and preserve the established successful response fields and status.

The Gate 2 adapter owns one outer `withTransaction` transaction. It claims the key before acquiring financial resource locks, checks current authorization, executes the existing financial writes only for a new operation, and persists the completed record before registering effects. Transaction and balance updates, transaction numbering, settlements, delivery status, and the completed result commit together. Invoice refresh, customer payment notification enqueue and customer-route cache invalidation are registered only by the winner and run after commit. Standalone delivery collection retains its existing invoice effect. Replay and rollback do not re-run those effects. This is not a durable effect delivery mechanism. F12 still owns recovery if the process stops after commit and before a post-commit effect runs.

## Evidence

- Route tests used actual Hono routes, auth middleware, controllers, and PostgreSQL services. Customer cases covered FIFO, alias equivalence, the simulated date boundary, explicit versus omitted date, amount/customer/operation conflicts, other actors and tenants, inactive accounts and customers, and denial of delivery staff at the administrator route.
- Delivery cases covered assigned collection, exact replay, amount/delivery/persisted-customer conflicts, tenant mismatch, missing collection permission, revoked assignment, and preserved partial, fully paid and pending advance behavior. Both routes rejected malformed keys and ignored existing unkeyed cache entries when processing a keyed action.
- For each route a database trigger paused the first HTTP request at completed-result insertion while it held the operation lock. `pg_blocking_pids` identified the matching request waiting on that backend before release. A competing changed command completed with a conflict. The tests observed one receipt, one settlement, one completed result, the expected balance, and one invoice refresh. Standalone delivery advanced its status version once. The customer path invoked notification and cache effects once.
- Cancelling the blocked backend before completion rolled back both routes. Independent snapshots matched the pre-request state, with no winner effects. Retrying then committed. Discarding that successful HTTP response and repeating the original key left the committed snapshot unchanged. Separate tests verified a bounded wait returns `409 IDEMPOTENCY_IN_PROGRESS` and that authority revoked while a request waits is applied before execution.
- Denial, rollback, and replay snapshots covered transactions, items, counters, customer balances, settlements, deliveries, operation records, invoice state, notification rows, A02 correction audits, and A02 outbox rows.

## Disposable database and commands

PostgreSQL **15.4** ran on **127.0.0.1:55441** in the new `initdb` cluster `C:/Users/devan/AppData/Local/Temp/farmilky-f05-g3-b48cce83e4b74ecaa9dec3b8f668339c`. PostgreSQL reported that directory and endpoint directly. The databases `farmilky_a02_test_f05_g3_clean` and `farmilky_a02_test_f05_g3_upgrade` were owned by the dedicated non-elevated test role `farmilky_a02_test`. The existing verifier checked the role, ownership, pinned loopback identity, and disposable marker. Both started with zero public tables. The A02 base produced 51 public tables, with no F05 table. The F05 migration was then applied and verified on both databases, including the populated upgrade fixture.

| Command | Result |
|---|---|
| `npx --no-install tsx scripts/migrations/a02-acceptance.mjs clean` and `upgrade` | Both passed on separate fresh targets |
| `npx --no-install tsx scripts/migrations/a03-f05-acceptance.mjs clean` and `upgrade` | Both passed on those targets |
| `npx --no-install tsc --noEmit` and `npm run build` | Passed |
| `npm test -- --reporter=dot`, with database integration enabled | **387 passed, 0 failed, 0 skipped**, 45 files |
| Focused database-enabled command below | **89 passed, 0 failed, 0 skipped**, 9 files on the upgraded database |
| `git diff --check` | Passed in all three repositories |

```text
npm test -- src/__tests__/integration/paymentCollectionOperation.test.ts src/__tests__/integration/paymentOperation.test.ts src/__tests__/unit/paymentFingerprint.test.ts src/__tests__/unit/subscriptionAuthorization.test.ts src/__tests__/integration/deliveryAuthorization.test.ts src/__tests__/integration/paymentAuthorization.test.ts src/__tests__/integration/deliveries.test.ts src/__tests__/unit/invoiceOutbox.test.ts src/__tests__/unit/wholesaleBuyerPayment.test.ts --reporter=dot
```

Both Vitest runs used `RUN_DB_INTEGRATION_TESTS=true` with verified disposable targets. The focused and full runs exercised A01 subscription authorization, A02 delivery authorization and replay, paid-correction settlement transfer and outbox recovery, A03 Phase 1 payment authorization, Gate 2 service and fingerprint tests, and existing wholesale behavior. The new file contributed 12 route cases and one shared harness assertion.

The Gate 2 cluster at `C:/Users/devan/AppData/Local/Temp/farmilky-f05-g2-bc4f6a7c921e4254b511482748f657fa` remained offline, with no listener on its former port 55439. It was neither reused nor targeted for deletion. The new Gate 3 cluster was stopped after verification. Its directory and test logs remain offline and its temporary connection files were removed.

## Changed files and remaining boundaries

- `src/modules/payments/payment.collectionOperation.ts`
- `src/modules/payments/payment.controller.ts`
- `src/modules/payments/payment.routes.ts`
- `src/modules/payments/payment.service.ts`
- `src/modules/deliveries/delivery.controller.ts`
- `src/modules/deliveries/delivery.routes.ts`
- `src/modules/deliveries/delivery.service.ts`
- `src/__tests__/integration/paymentCollectionOperation.test.ts`
- This report

Unkeyed callers and direct service callers without the route adapter still bypass durable operation identity. Payment edit/delete, generic financial mutations, reconciliation, embedded delivery collection, instant delivery, and other endpoints keep their existing behavior. Delivery debit selection, pending advance behavior, and unchecked optimistic status update remain F06 work. F07 and F08 were not started. The standalone historical migration 0003 issue remains separate. No migrations, authorization defaults, Console files, or Mobile files changed in this gate. Nothing was staged, committed, pushed, or deployed.
