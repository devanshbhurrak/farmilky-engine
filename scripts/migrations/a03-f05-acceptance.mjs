import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Client } from 'pg';
import { verifyDisposableDatabase } from '../../src/__tests__/integration/disposableDatabase.ts';

const mode = process.argv[2];
assert(['clean', 'upgrade', 'collision'].includes(mode));
const target = await verifyDisposableDatabase();
const client = new Client({ connectionString: target.url });
const migration = await readFile(new URL('./a03_f05_payment_operations.sql', import.meta.url), 'utf8');
await client.connect();
try {
  const [identity] = (await client.query(`select current_database() as database, current_user as role,
    version(), host(inet_server_addr()) as host, inet_server_port() as port,
    (select count(*)::int from pg_tables where schemaname = 'public') as tables,
    to_regclass('public.payment_operations') as operation_table,
    to_regclass('public.delivery_correction_audits') as a02_audit`)).rows;
  assert(identity.a02_audit);
  assert.equal(identity.operation_table, null);
  console.log(mode, identity);
  if (mode === 'upgrade') {
    await client.query(`insert into transactions (tenant_id, txn_number, party_type, party_id, txn_type, entry_type, amount, description)
      select tenant_id, 'F05-UPGRADE', 'customer', id, 'payment', 'credit', 10, 'Upgrade fixture'
      from users order by id limit 1`);
  }
  const snapshot = async () => {
    const tables = ['tenants', 'users', 'transactions', 'transaction_items', 'transaction_settlements',
      'deliveries', 'delivery_outcome_replays', 'delivery_correction_audits', 'invoice_sync_outbox'];
    return Promise.all(tables.map(async name => (await client.query(
      `select to_jsonb(t) as row from public.${name} t order by to_jsonb(t)::text`,
    )).rows));
  };
  const before = await snapshot();
  if (mode === 'upgrade') assert(before[2].length > 0 && before[5].length > 0);
  await client.query(migration);
  assert.deepEqual(await snapshot(), before);
  assert.deepEqual((await client.query(`select conname, contype from pg_constraint
    where conrelid = 'public.payment_operations'::regclass and contype = 'u'`)).rows,
  [{ conname: 'payment_operations_tenant_key_unique', contype: 'u' }]);
  assert.equal((await client.query('select count(*)::int as count from payment_operations')).rows[0].count, 0);
  if (mode === 'collision') {
    await client.query(`insert into tenants (name, slug) values ('Collision A', 'f05-a'), ('Collision B', 'f05-b');
      insert into users (tenant_id, name, phone, password_hash) select id, 'Fixture', '9123456789', 'fixture-only' from tenants`);
    const insert = `insert into payment_operations
      (tenant_id, actor_id, key, operation, resource_type, resource_key, fingerprint_version, fingerprint, response_status, response)
      select u.tenant_id, u.id, 'shared-key', 'customer.record', 'customer', u.id::text,
      1, repeat('a', 64), 201, '{"success":true,"data":null}'::jsonb
      from users u join tenants t on t.id=u.tenant_id where t.slug = $1`;
    await client.query(insert, ['f05-a']);
    await client.query(insert, ['f05-b']);
    await assert.rejects(client.query(insert, ['f05-a']), { code: '23505', constraint: 'payment_operations_tenant_key_unique' });
    assert.equal((await client.query('select count(*)::int as count from payment_operations')).rows[0].count, 2);
  }
  console.log('F05 migration scenario passed:', mode);
} finally {
  await client.end();
}
