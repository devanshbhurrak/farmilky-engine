import { describe, expect, it } from 'vitest';
import { readDisposableDatabaseTarget } from '../integration/databaseSafety.js';

describe('disposable database configuration', () => {
  const marker = 'a'.repeat(32);
  const isolated = 'postgresql://farmilky_a02_test:fixture@127.0.0.1:15432/farmilky_a02_test_fixture';

  it('requires the dedicated URL even when DATABASE_URL exists', () => {
    expect(() => readDisposableDatabaseTarget({ DATABASE_URL: isolated, FARMILKY_TEST_DB_MARKER: marker })).toThrow();
  });

  it.each([
    isolated.replace('127.0.0.1', 'shared.example'),
    isolated.replace(':15432', ''),
    isolated.replace('farmilky_a02_test_fixture', 'postgres'),
    isolated.replace('farmilky_a02_test:', 'postgres:'),
    `${isolated}?options=-csearch_path%3Dother`,
  ])('rejects unsafe target %s', (url) => {
    expect(() => readDisposableDatabaseTarget({ FARMILKY_TEST_DATABASE_URL: url, FARMILKY_TEST_DB_MARKER: marker })).toThrow();
  });

  it('accepts a dedicated local target for subsequent server verification', () => {
    expect(readDisposableDatabaseTarget({ FARMILKY_TEST_DATABASE_URL: isolated, FARMILKY_TEST_DB_MARKER: marker }))
      .toMatchObject({ database: 'farmilky_a02_test_fixture', port: 15432, marker });
  });
});
