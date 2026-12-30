import { describe, expect, it, vi } from 'vitest';

const { transaction } = vi.hoisted(() => ({ transaction: vi.fn() }));
vi.mock('../../shared/db/client.js', () => ({ db: { transaction } }));

import { afterCommit, withTransaction, type DrizzleTx } from '../../shared/db/transaction.js';

describe('transaction commit effects', () => {
  it('executes one effect per key after the commit resolves', async () => {
    const events: string[] = [];
    const tx = {} as DrizzleTx;
    transaction.mockImplementationOnce(async callback => {
      const result = await callback(tx);
      events.push('commit');
      return result;
    });
    await expect(withTransaction(async current => {
      const sync = async () => { events.push('sync'); };
      afterCommit(current, 'invoice', sync);
      afterCommit(current, 'invoice', sync);
      expect(events).toEqual([]);
      return 'saved';
    })).resolves.toBe('saved');
    expect(events).toEqual(['commit', 'sync']);
  });

  it('discards queued effects when commit fails', async () => {
    const effect = vi.fn(async () => undefined);
    transaction.mockImplementationOnce(async callback => {
      await callback({});
      throw new Error('commit failed');
    });
    await expect(withTransaction(async tx => {
      afterCommit(tx, 'invoice', effect);
    })).rejects.toThrow('commit failed');
    expect(effect).not.toHaveBeenCalled();
  });
});
