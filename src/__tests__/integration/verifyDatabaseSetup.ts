import { randomBytes } from 'node:crypto';
import { verifyDisposableDatabase } from './disposableDatabase.js';

if (process.env.RUN_DB_INTEGRATION_TESTS === 'true') {
  const target = await verifyDisposableDatabase();
  // Only publish the verified URL after the read-only identity probe succeeds.
  process.env.DATABASE_URL = target.url;
  for (const key of ['JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET', 'CRON_SECRET']) {
    process.env[key] = randomBytes(32).toString('hex');
  }
  for (const key of Object.keys(process.env)) {
    if (/^(REDIS_URL$|WHATSAPP_|R2_)/.test(key)) process.env[key] = '';
  }
  process.env.WHATSAPP_ENABLED = 'false';
}
