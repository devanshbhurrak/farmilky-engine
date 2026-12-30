import { beforeAll, describe, expect, it } from 'vitest';

// Opt-in runs the disposable database identity check in Vitest setup before importing tests.
const hasDb = process.env.RUN_DB_INTEGRATION_TESTS === 'true';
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
