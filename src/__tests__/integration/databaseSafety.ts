export function readDisposableDatabaseTarget(env: NodeJS.ProcessEnv) {
  const marker = env.FARMILKY_TEST_DB_MARKER;
  if (!env.FARMILKY_TEST_DATABASE_URL || !marker || !/^[a-f0-9]{32,64}$/.test(marker)) {
    throw new Error('Integration tests require FARMILKY_TEST_DATABASE_URL and a disposable database marker');
  }
  let url: URL;
  try { url = new URL(env.FARMILKY_TEST_DATABASE_URL); }
  catch { throw new Error('Invalid disposable database URL'); }
  const database = url.pathname.slice(1);
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.hostname !== '127.0.0.1' || !url.port ||
      !/^farmilky_a02_test_[a-z0-9_]+$/.test(database) || url.username !== 'farmilky_a02_test' ||
      !url.password || url.search || url.hash) {
    throw new Error('Integration tests require an explicit loopback port, dedicated test database name and test role, and no connection options');
  }
  const serverAddress = env.FARMILKY_TEST_DB_SERVER_ADDRESS ?? '127.0.0.1';
  if (!isIPv4(serverAddress)) throw new Error('Invalid disposable PostgreSQL server address');
  return { url: url.toString(), database, marker, port: Number(url.port), serverAddress };
}
import { isIPv4 } from 'node:net';

