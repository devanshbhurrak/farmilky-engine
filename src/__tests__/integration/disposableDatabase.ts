import { Client } from 'pg';
import { readDisposableDatabaseTarget } from './databaseSafety.js';

export async function verifyDisposableDatabase(env: NodeJS.ProcessEnv = process.env) {
  const target = readDisposableDatabaseTarget(env);
  const client = new Client({ connectionString: target.url, connectionTimeoutMillis: 4000, query_timeout: 5000 });
  try {
    await client.connect();
    const { rows: [identity] } = await client.query(`
      select current_database() as database, current_user as username,
        host(inet_server_addr()) as address, inet_server_port() as port,
        current_setting('server_version_num')::int as version,
        shobj_description(d.oid, 'pg_database') as marker,
        pg_get_userbyid(d.datdba) as owner,
        r.rolsuper or r.rolcreaterole or r.rolcreatedb or r.rolreplication or r.rolbypassrls as elevated
      from pg_database d join pg_roles r on r.rolname = current_user
      where d.datname = current_database()
    `);
    if (!identity || identity.database !== target.database || identity.marker !== `farmilky-a02-disposable:${target.marker}` ||
        identity.username !== 'farmilky_a02_test' || identity.elevated ||
        identity.address !== target.serverAddress || identity.owner !== identity.username ||
        identity.port !== target.port || identity.version < 150000 || identity.version >= 160000) {
      throw new Error('Unexpected database identity');
    }
  } catch {
    throw new Error('Disposable PostgreSQL verification failed. Check server identity, role privileges, port, and database marker.');
  } finally {
    await client.end();
  }
  return target;
}
