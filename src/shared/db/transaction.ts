import { db } from './client.js';
import { logger } from '../utils/logger.js';

export type DrizzleTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

type CommitEffect = () => Promise<unknown>;
const effectsByTransaction = new WeakMap<DrizzleTx, Map<string, CommitEffect>>();

export function afterCommit(tx: DrizzleTx, key: string, effect: CommitEffect): void {
  const effects = effectsByTransaction.get(tx);
  if (!effects) throw new Error('Commit effects require a transaction managed by withTransaction');
  effects.set(key, effect);
}

export async function withTransaction<T>(fn: (tx: DrizzleTx) => Promise<T>): Promise<T> {
  const effects = new Map<string, CommitEffect>();
  const result = await db.transaction(async (tx) => {
    effectsByTransaction.set(tx, effects);
    try {
      return await fn(tx);
    } finally {
      effectsByTransaction.delete(tx);
    }
  });
  for (const effect of effects.values()) {
    try {
      await effect();
    } catch (err) {
      logger.error({ err }, 'Post-commit action failed');
    }
  }
  return result;
}
