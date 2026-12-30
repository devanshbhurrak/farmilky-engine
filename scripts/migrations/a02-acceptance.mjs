import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { verifyDisposableDatabase } from '../../src/__tests__/integration/disposableDatabase.ts';

const mode = process.argv[2];
assert(['clean', 'upgrade', 'collision'].includes(mode), 'Expected clean, upgrade, or collision');
const target = await verifyDisposableDatabase();
const client = new Client({ connectionString: target.url });
const migrationsFolder = fileURLToPath(new URL('../../drizzle/', import.meta.url));
const journal = JSON.parse(await readFile(new URL('../../drizzle/meta/_journal.json', import.meta.url), 'utf8'));
const pendingEnum = journal.entries.findIndex(entry => entry.tag === '0003_curious_mephistopheles');
const laterEnum = journal.entries.findIndex(entry => entry.tag === '0004_puzzling_black_panther');
const duplicateAdd = `ALTER TYPE "public"."txn_reference_type" ADD VALUE 'delivery' BEFORE 'order';`;
const migrations = readMigrationFiles({ migrationsFolder });
assert(laterEnum >= 0);
assert(pendingEnum >= 0 && pendingEnum < laterEnum);
assert.equal(migrations[laterEnum].sql.filter(statement => statement.trim() === duplicateAdd).length, 1);
// Keep the original source hashes and journal dates. Only the known duplicate
// statement is made conditional when replaying history on a disposable database.
migrations[laterEnum].sql = migrations[laterEnum].sql.map(statement => statement.trim() === duplicateAdd
  ? duplicateAdd.replace('ADD VALUE ', 'ADD VALUE IF NOT EXISTS ') : statement);

await client.connect();
try {
  const { rows: [identity] } = await client.query(`select version() as version, current_database() as database,
    (select count(*)::int from pg_tables where schemaname = 'public') as tables`);
  assert.equal(identity.tables, 0, 'Acceptance migration requires a fresh disposable target');
  console.log({ stage: mode, host: '127.0.0.1', port: target.port, ...identity });
  const db = drizzle(client);
  // The node-postgres migrator delegates to this same dialect implementation.
  for (const [index, migration] of migrations.entries()) {
    if (index === pendingEnum) {
      // 0003 adds pending and uses it as a column default in the same migration.
      // PostgreSQL requires the enum value to be committed before that use.
      await client.query(`ALTER TYPE public.delivery_outcome ADD VALUE IF NOT EXISTS 'pending' BEFORE 'delivered'`);
    }
    await db.dialect.migrate([migration], db.session, { migrationsFolder });
    console.log(`Applied historical migration ${journal.entries[index].tag}`);
  }
  const { rows: applied } = await client.query('select hash, created_at from drizzle.__drizzle_migrations order by created_at');
  assert.deepEqual(applied.map(row => [row.hash, Number(row.created_at)]), migrations.map(m => [m.hash, m.folderMillis]));
  const forward = await readFile(new URL('./a023_delivery_integrity.sql', import.meta.url), 'utf8');

  if (mode !== 'clean') {
    await client.query(`insert into tenants (name, slug) values ('Acceptance A', 'fixture-a'), ('Acceptance B', 'fixture-b');
      insert into users (tenant_id, name, phone, password_hash) select id, 'Fixture', '9123456789', 'test-only' from tenants;
      insert into deliveries (tenant_id, customer_id, type, delivery_date, idempotency_key)
      select u.tenant_id, u.id, 'instant', date '2026-01-01', case when t.slug = 'fixture-a' then 'fixture-key' else null end
      from users u join tenants t on t.id = u.tenant_id`);
  }
  if (mode === 'collision') {
    await client.query(`alter table deliveries drop constraint deliveries_idempotency_key_unique;
      insert into deliveries (tenant_id, customer_id, type, delivery_date, idempotency_key)
      select tenant_id, customer_id, type, delivery_date, idempotency_key from deliveries where idempotency_key is not null`);
    await assert.rejects(client.query(forward), /duplicate delivery idempotency keys/);
    await client.query('rollback');
    const { rows: [state] } = await client.query(`select to_regclass('public.invoice_sync_outbox') as outbox,
      (select count(*)::int from deliveries) as deliveries`);
    assert.deepEqual(state, { outbox: null, deliveries: 3 });
    console.log('Collision guard rejected the upgrade and left all fixture rows intact');
  } else {
    const snapshot = () => client.query('select * from deliveries order by id').then(result => result.rows);
    const before = await snapshot();
    await client.query(forward);
    assert.deepEqual(await snapshot(), before);
    const { rows: [schema] } = await client.query(`select
      to_regclass('public.invoice_sync_outbox') is not null as outbox,
      to_regclass('public.deliveries_tenant_idempotency_key_uidx') is not null as replay_index,
      exists(select 1 from information_schema.columns where table_schema = 'public' and table_name = 'tenants'
        and column_name = 'tenant_settings' and data_type = 'jsonb' and is_nullable = 'NO') as tenant_settings,
      (select count(*) = 3 from information_schema.columns where table_schema = 'public' and table_name = 'subscriptions'
        and column_name in ('scheduled_delivery_schedule', 'scheduled_custom_days', 'scheduled_end_date')) as subscription_schedule,
      exists(select 1 from information_schema.columns where table_schema = 'public' and table_name = 'transactions'
        and column_name = 'reconciled' and data_type = 'boolean' and is_nullable = 'NO') as payment_reconciliation,
      exists(select 1 from pg_trigger where tgrelid = 'delivery_correction_audits'::regclass
        and tgname = 'delivery_correction_audits_append_only' and tgtype = 58 and tgenabled = 'O') as audit_trigger`);
    assert.deepEqual(schema, { outbox: true, replay_index: true, tenant_settings: true,
      subscription_schedule: true, payment_reconciliation: true, audit_trigger: true });
    if (mode === 'upgrade') {
      await client.query(`update deliveries set idempotency_key = 'fixture-key' where idempotency_key is null`);
      await assert.rejects(client.query(`insert into deliveries (tenant_id, customer_id, type, delivery_date, idempotency_key)
        select tenant_id, customer_id, type, delivery_date, idempotency_key from deliveries limit 1`), { code: '23505' });
    }
    console.log({ historicalMigrations: applied.length, preservedDeliveries: before.length, ...schema });
  }
} finally {
  await client.end();
}
