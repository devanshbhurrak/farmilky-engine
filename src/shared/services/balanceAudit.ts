import { and, eq, isNull, sql } from 'drizzle-orm';
import { isNotVoidCounterEntry } from '../../modules/transactions/transaction.repository.js';
import { db } from '../db/client.js';
import { suppliers, transactions, users } from '../db/schema/index.js';
import { logger } from '../utils/logger.js';
import { round2 } from '../utils/dateUtils.js';

export interface PartyDrift {
  partyType: 'customer' | 'supplier';
  partyId: string;
  name: string;
  cachedBalance: number;
  ledgerBalance: number;
  drift: number;
}

export interface BalanceAuditResult {
  tenantId: string;
  customersAudited: number;
  suppliersAudited: number;
  driftsFound: PartyDrift[];
  repairedCount: number;
}

/**
 * Audit cached balances (`users.account_balance`, `suppliers.balance`) against
 * the true net sum of all active subledger transactions.
 *
 * If `repair: true`, auto-heals any discrepancies and logs the repair.
 */
export async function auditAndReconcileBalances(
  tenantId: string,
  options: { repair?: boolean } = {},
): Promise<BalanceAuditResult> {
  const { repair = false } = options;
  const driftsFound: PartyDrift[] = [];
  let repairedCount = 0;

  // 1. Audit Customers
  const customerRows = await db
    .select({
      id: users.id,
      name: users.name,
      cachedBalance: users.accountBalance,
      ledgerBalance: sql<string>`COALESCE(SUM(CASE
        WHEN ${transactions.entryType} = 'debit' THEN ${transactions.amount}
        WHEN ${transactions.entryType} = 'credit' THEN -${transactions.amount}
        ELSE 0 END), 0)`,
    })
    .from(users)
    .leftJoin(
      transactions,
      and(
        eq(transactions.tenantId, tenantId),
        eq(transactions.partyType, 'customer'),
        eq(transactions.partyId, users.id),
        eq(transactions.status, 'active'),
        isNotVoidCounterEntry,
      ),
    )
    .where(
      and(
        eq(users.tenantId, tenantId),
        eq(users.role, 'customer'),
        isNull(users.deletedAt),
      ),
    )
    .groupBy(users.id, users.name, users.accountBalance);

  for (const row of customerRows) {
    const cached = round2(Number(row.cachedBalance ?? 0));
    const ledger = round2(Number(row.ledgerBalance ?? 0));
    const diff = round2(Math.abs(cached - ledger));

    if (diff > 0.009) {
      driftsFound.push({
        partyType: 'customer',
        partyId: row.id,
        name: row.name,
        cachedBalance: cached,
        ledgerBalance: ledger,
        drift: round2(cached - ledger),
      });

      if (repair) {
        await db
          .update(users)
          .set({ accountBalance: ledger.toFixed(2), updatedAt: new Date() })
          .where(and(eq(users.id, row.id), eq(users.tenantId, tenantId)));
        repairedCount++;
        logger.warn(
          { tenantId, customerId: row.id, cached, ledger, diff },
          '[BalanceAudit] Auto-repaired customer balance drift',
        );
      }
    }
  }

  // 2. Audit Suppliers
  const supplierRows = await db
    .select({
      id: suppliers.id,
      name: suppliers.name,
      cachedBalance: suppliers.balance,
      ledgerBalance: sql<string>`COALESCE(SUM(CASE
        WHEN ${transactions.entryType} = 'credit' THEN ${transactions.amount}
        WHEN ${transactions.entryType} = 'debit' THEN -${transactions.amount}
        ELSE 0 END), 0)`,
    })
    .from(suppliers)
    .leftJoin(
      transactions,
      and(
        eq(transactions.tenantId, tenantId),
        eq(transactions.partyType, 'supplier'),
        eq(transactions.partyId, suppliers.id),
        eq(transactions.status, 'active'),
      ),
    )
    .where(
      and(
        eq(suppliers.tenantId, tenantId),
        isNull(suppliers.deletedAt),
      ),
    )
    .groupBy(suppliers.id, suppliers.name, suppliers.balance);

  for (const row of supplierRows) {
    const cached = round2(Number(row.cachedBalance ?? 0));
    const ledger = round2(Number(row.ledgerBalance ?? 0));
    const diff = round2(Math.abs(cached - ledger));

    if (diff > 0.009) {
      driftsFound.push({
        partyType: 'supplier',
        partyId: row.id,
        name: row.name,
        cachedBalance: cached,
        ledgerBalance: ledger,
        drift: round2(cached - ledger),
      });

      if (repair) {
        await db
          .update(suppliers)
          .set({ balance: ledger.toFixed(2), updatedAt: new Date() })
          .where(and(eq(suppliers.id, row.id), eq(suppliers.tenantId, tenantId)));
        repairedCount++;
        logger.warn(
          { tenantId, supplierId: row.id, cached, ledger, diff },
          '[BalanceAudit] Auto-repaired supplier balance drift',
        );
      }
    }
  }

  return {
    tenantId,
    customersAudited: customerRows.length,
    suppliersAudited: supplierRows.length,
    driftsFound,
    repairedCount,
  };
}
