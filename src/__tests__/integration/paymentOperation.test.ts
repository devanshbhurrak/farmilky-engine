import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { beforeAll, expect, it } from 'vitest';
import { dbOnly } from './helpers.js';

function barrier<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

dbOnly('durable payment operations', () => {
  const modules = async () => ({
    ...(await import('../../shared/db/client.js')),
    ...(await import('../../shared/db/transaction.js')),
    ...(await import('../../shared/db/schema/index.js')),
    ...(await import('../../modules/payments/payment.operation.js')),
    ...(await import('../../modules/payments/payment.fingerprint.js')),
  });
  let m: Awaited<ReturnType<typeof modules>>;
  let tenantId: string;
  let actorId: string;
  let otherActorId: string;
  let otherTenantId: string;
  let otherTenantActorId: string;
  const auth: Parameters<typeof import('../../modules/payments/payment.operation.js').beginPaymentOperation>[2] = {
    current: async () => true,
    replay: async () => true,
  };
  const result = {
    status: 201,
    response: { success: true as const, data: { id: 'receipt', amount: '10.00', notes: 'private', accessToken: 'secret' } },
  };

  beforeAll(async () => {
    m = await modules();
    const [tenant, other] = await m.db.insert(m.tenants).values([
      { name: 'Payment operation A', slug: randomUUID() },
      { name: 'Payment operation B', slug: randomUUID() },
    ]).returning();
    tenantId = tenant.id;
    otherTenantId = other.id;
    const [actor, otherActor, otherTenantActor] = await m.db.insert(m.users).values([
      { tenantId, name: 'Actor', role: 'admin', phone: '9123456780', passwordHash: 'fixture-only' },
      { tenantId, name: 'Other actor', role: 'admin', phone: '9123456781', passwordHash: 'fixture-only' },
      { tenantId: otherTenantId, name: 'Other tenant actor', role: 'admin', phone: '9123456780', passwordHash: 'fixture-only' },
    ]).returning();
    actorId = actor.id;
    otherActorId = otherActor.id;
    otherTenantActorId = otherTenantActor.id;
  });

  function identity(key = randomUUID() as string) {
    return {
      tenantId, actorId, key, operation: 'customer.record' as const, resourceType: 'customer' as const,
      resourceKey: randomUUID(), ...m.fingerprintPaymentCommand({ amount: '10.00' }),
    };
  }

  async function save(tx: Parameters<typeof m.beginPaymentOperation>[0], command: ReturnType<typeof identity>) {
    const decision = await m.beginPaymentOperation(tx, command, auth);
    if (decision.kind !== 'execute') throw new Error('Expected execution');
    return decision.complete(result);
  }

  it('persists a sanitized completed result and requires current and historical authorization to retrieve it', async () => {
    const command = identity();
    const response = await m.withTransaction(tx => save(tx, command));
    expect(response).toEqual({ success: true, data: { id: 'receipt', amount: '10.00' } });
    const [stored] = await m.db.select().from(m.paymentOperations).where(eq(m.paymentOperations.key, command.key));
    expect(stored).toMatchObject({ ...command, responseStatus: 201, response });
    const open = (authorization = auth) => m.withTransaction(tx => m.beginPaymentOperation(tx, command, authorization));
    expect(await open()).toEqual({ kind: 'replay', status: 201, response });
    expect(await open({ ...auth, current: async () => false })).toEqual({ kind: 'denied' });
    expect(await open({
      ...auth,
      replay: async (_tx, metadata) => {
        expect(metadata).not.toHaveProperty('response');
        return false;
      },
    })).toEqual({ kind: 'denied' });
  });

  it('isolates actors and tenants, and conflicts on changed operation, resource, fingerprint, or version', async () => {
    const command = identity();
    await m.withTransaction(tx => save(tx, command));
    const open = (patch: Partial<Parameters<typeof m.beginPaymentOperation>[1]>) =>
      m.withTransaction(tx => m.beginPaymentOperation(tx, { ...command, ...patch }, auth));
    expect(await open({ actorId: otherActorId })).toEqual({ kind: 'denied' });
    for (const patch of [
      { operation: 'payment.edit' as const }, { resourceKey: randomUUID() },
      { fingerprint: 'a'.repeat(64) }, { fingerprintVersion: 2 },
    ]) expect(await open(patch)).toEqual({ kind: 'conflict', code: 'IDEMPOTENCY_KEY_CONFLICT' });

    await m.withTransaction(tx => save(tx, { ...command, actorId: otherTenantActorId, tenantId: otherTenantId }));
    await expect(m.db.insert(m.paymentOperations).values({ ...command, responseStatus: 201, response: result.response }))
      .rejects.toMatchObject({ cause: { code: '23505' } });
  });

  it('rolls back completion atomically and releases the lock on the same connection', async () => {
    const command = identity();
    const { Client } = await import('pg');
    const { drizzle } = await import('drizzle-orm/node-postgres');
    const schema = await import('../../shared/db/schema/index.js');
    const client = new Client({ connectionString: m.getDatabaseUrl() });
    await client.connect();
    try {
      const connection = drizzle(client, { schema });
      const [{ pid }] = (await client.query('select pg_backend_pid() as pid')).rows;
      const noLock = async () => {
        const [{ count }] = (await client.query(
          "select count(*)::int as count from pg_locks where pid = $1 and locktype = 'advisory'", [pid],
        )).rows;
        expect(count).toBe(0);
      };
      await expect(connection.transaction(async tx => {
        await save(tx, command);
        expect(await m.db.select().from(m.paymentOperations).where(eq(m.paymentOperations.key, command.key))).toEqual([]);
        throw new Error('injected rollback');
      })).rejects.toThrow('injected rollback');
      await noLock();
      expect(await m.db.select().from(m.paymentOperations).where(eq(m.paymentOperations.key, command.key))).toEqual([]);
      await connection.transaction(tx => save(tx, command));
      await noLock();
      const replay = await connection.transaction(tx => m.beginPaymentOperation(tx, command, auth));
      expect(replay.kind).toBe('replay');
      await noLock();
    } finally {
      await client.end();
    }
  });

  it('observes an actual advisory-lock waiter before committing and then replays the winner', async () => {
    const command = identity();
    const ready = barrier<number>();
    const release = barrier<void>();
    const waiterReady = barrier<number>();
    const holder = m.withTransaction(async tx => {
      const response = await save(tx, command);
      const pid = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
      ready.resolve(pid.rows[0]!.pid);
      await release.promise;
      return response;
    });
    void holder.catch(ready.reject);
    const holderPid = await ready.promise;
    const waiter = m.withTransaction(async tx => {
      const pid = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
      waiterReady.resolve(pid.rows[0]!.pid);
      return m.beginPaymentOperation(tx, command, auth, 5000);
    });
    void waiter.catch(waiterReady.reject);
    try {
      const waiterPid = await waiterReady.promise;
      await expect.poll(async () => {
        const { rows } = await m.db.execute<{ blocked: boolean }>(
          sql`select ${holderPid} = any(pg_blocking_pids(${waiterPid})) as blocked`,
        );
        return rows[0]?.blocked;
      }, { timeout: 2500 }).toBe(true);
      expect(await m.db.select().from(m.paymentOperations).where(eq(m.paymentOperations.key, command.key))).toEqual([]);
      release.resolve();
      expect(await waiter).toEqual({ kind: 'replay', status: 201, response: await holder });
      expect(await m.db.select().from(m.paymentOperations).where(eq(m.paymentOperations.key, command.key))).toHaveLength(1);
    } finally {
      release.resolve();
      await Promise.allSettled([holder, waiter]);
    }
  });

  it('times out without poisoning the caller transaction and permits independent tenant locks', async () => {
    const command = identity();
    await m.withTransaction(async holder => {
      await m.lockPaymentOperation(holder, tenantId, command.key);
      await m.withTransaction(async tx => {
        await tx.execute(sql`set local lock_timeout = '770ms'`);
        const decision = await m.beginPaymentOperation(tx, command, auth, 75);
        expect(decision).toMatchObject({ kind: 'wait-timeout', error: { code: 'IDEMPOTENCY_IN_PROGRESS', status: 409 } });
        const config = await tx.execute<{ timeout: string }>(sql`select current_setting('lock_timeout') as timeout`);
        expect(config.rows[0]?.timeout).toBe('770ms');
        await m.lockPaymentOperation(tx, otherTenantId, command.key, 250);
      });
    });
    await m.withTransaction(tx => save(tx, command));
  });

  it('uses exact operation identity even when two completed operations share an advisory lock', async () => {
    const one = identity();
    const two = identity();
    await m.withTransaction(async tx => {
      // Force PostgreSQL to map both distinct scopes to the same advisory ID.
      await tx.execute(sql`create schema f05_collision_fixture`);
      await tx.execute(sql`create function f05_collision_fixture.hashtextextended(text, bigint)
        returns bigint language sql immutable as 'select 717171::bigint'`);
      await tx.execute(sql`set local search_path = f05_collision_fixture, pg_catalog, public`);
      await save(tx, one);
      const second = await m.beginPaymentOperation(tx, two, auth);
      if (second.kind !== 'execute') throw new Error('Collision confused two distinct keys');
      await second.complete({ ...result, response: { success: true, data: { id: 'second-receipt' } } });
      const { rows } = await tx.execute<{ count: number }>(sql`select count(*)::int as count
        from pg_locks where pid = pg_backend_pid() and locktype = 'advisory'`);
      expect(rows[0]?.count).toBe(1);
      await tx.execute(sql`drop function f05_collision_fixture.hashtextextended(text, bigint)`);
      await tx.execute(sql`drop schema f05_collision_fixture`);
    });
    expect(await m.withTransaction(tx => m.beginPaymentOperation(tx, two, auth))).toMatchObject({
      kind: 'replay', response: { data: { id: 'second-receipt' } },
    });
    expect(await m.withTransaction(tx => m.beginPaymentOperation(tx, one, auth))).toMatchObject({
      kind: 'replay', response: { data: { id: 'receipt' } },
    });
  });

  it('rejects a pending response status at the database boundary', async () => {
    await expect(m.db.insert(m.paymentOperations).values({
      ...identity(), responseStatus: 202, response: result.response,
    })).rejects.toMatchObject({ cause: { code: '23514' } });
  });
});
