import { beforeAll, describe, expect, it } from 'vitest';

// Integration tests write to PostgreSQL. Opt in explicitly with
// RUN_DB_INTEGRATION_TESTS=true after confirming DATABASE_URL targets a test DB.
const hasDb = Boolean(
  process.env.RUN_DB_INTEGRATION_TESTS === 'true' &&
    process.env.DATABASE_URL &&
    process.env.JWT_ACCESS_SECRET &&
    process.env.JWT_REFRESH_SECRET,
);
const describeDb = hasDb ? describe : describe.skip;

export function dbOnly(name: string, fn: () => void): void {
  describeDb(name, fn);
}

export function tenantSlug(): string {
  return `test-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
}

describe('integration harness', () => {
  it('runs unit suite without a database', () => {
    expect(true).toBe(true);
  });
});

beforeAll(() => {
  if (hasDb) {
    process.env.NODE_ENV = 'test';
  }
});
