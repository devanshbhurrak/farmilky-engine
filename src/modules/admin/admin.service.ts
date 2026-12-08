import { sql } from 'drizzle-orm';
import { db } from '../../shared/db/client.js';
import { getCache } from '../../shared/cache/index.js';
import { istToday, toDateOnlyString } from '../../shared/utils/dateUtils.js';

const ADMIN_STATS_TTL_SECONDS = 60;

export async function invalidateAdminDashboardCache(tenantId: string): Promise<void> {
  const cache = getCache();
  await Promise.allSettled([
    cache.del(`v1:admin:stats:${tenantId}`),
    cache.del(`v1:admin:profit:${tenantId}`),
    cache.del(`v1:admin:perf:${tenantId}:7`),
  ]);
}

/**
 * `db.execute` returns `{ rows }` on node-postgres / neon-serverless and a
 * plain array on HTTP drivers. Normalize both so reporting never silently
 * reads `undefined` and reports zeroes.
 */
function rowsOf<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  const maybe = result as { rows?: T[] } | null | undefined;
  return Array.isArray(maybe?.rows) ? maybe!.rows! : [];
}

function monthStartStr(now: Date): string {
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  return `${now.getFullYear()}-${mm}-01`;
}

interface StatsRow {
  total_customers: number;
  total_orders: number;
  total_revenue: number;
  active_subscriptions: number;
  today_deliveries: number;
  today_delivered: number;
  monthly_revenue: number;
  pending_payments: number;
  pending_amount: number;
}

/** GET /stats — single SQL with subselects. */
export async function getAdminStats(tenantId: string): Promise<StatsRow> {
  const cacheKey = `v1:admin:stats:${tenantId}`;
  const cached = await getCache().get<StatsRow>(cacheKey).catch(() => null);
  if (cached) return cached;

  const today = toDateOnlyString(istToday());
  const monthStart = monthStartStr(new Date());
  const rows = rowsOf<StatsRow>(await db.execute(sql`
    SELECT
      (SELECT count(*)::int FROM users
        WHERE tenant_id = ${tenantId} AND role = 'customer' AND deleted_at IS NULL) AS total_customers,
      (SELECT count(*)::int FROM orders
        WHERE tenant_id = ${tenantId} AND order_status <> 'cancelled') AS total_orders,
      (SELECT COALESCE(SUM(t.amount), 0)::float8 FROM transactions t
        WHERE t.tenant_id = ${tenantId} AND t.txn_type IN ('delivery', 'order')
          AND t.entry_type = 'debit' AND t.status = 'active'
          AND NOT EXISTS (SELECT 1 FROM transactions r WHERE r.voided_by_txn_id = t.id)
      ) AS total_revenue,
      (SELECT count(*)::int FROM subscriptions
        WHERE tenant_id = ${tenantId} AND status = 'active') AS active_subscriptions,
      (SELECT count(*)::int FROM (
        SELECT id FROM deliveries
        WHERE tenant_id = ${tenantId} AND delivery_date = ${today} AND deleted_at IS NULL
        UNION
        SELECT id FROM subscription_deliveries
        WHERE tenant_id = ${tenantId} AND delivery_date = ${today}
      ) d_today) AS today_deliveries,
      (SELECT count(*)::int FROM (
        SELECT id FROM deliveries
        WHERE tenant_id = ${tenantId} AND delivery_date = ${today} AND status = 'delivered' AND deleted_at IS NULL
        UNION
        SELECT id FROM subscription_deliveries
        WHERE tenant_id = ${tenantId} AND delivery_date = ${today} AND status = 'delivered'
      ) d_deliv) AS today_delivered,
      (SELECT COALESCE(SUM(t.amount), 0)::float8 FROM transactions t
        WHERE t.tenant_id = ${tenantId} AND t.txn_type IN ('delivery', 'order')
          AND t.entry_type = 'debit' AND t.status = 'active'
          AND t.effective_date >= ${monthStart}
          AND NOT EXISTS (SELECT 1 FROM transactions r WHERE r.voided_by_txn_id = t.id)
      ) AS monthly_revenue,
      (SELECT count(*)::int FROM users
        WHERE tenant_id = ${tenantId} AND role = 'customer' AND deleted_at IS NULL
          AND account_balance > 0) AS pending_payments,
      (SELECT COALESCE(SUM(account_balance), 0)::float8 FROM users
        WHERE tenant_id = ${tenantId} AND role = 'customer' AND deleted_at IS NULL
          AND account_balance > 0) AS pending_amount
  `));
  const r = rows[0];
  if (!r) {
    return {
      total_customers: 0,
      total_orders: 0,
      total_revenue: 0,
      active_subscriptions: 0,
      today_deliveries: 0,
      today_delivered: 0,
      monthly_revenue: 0,
      pending_payments: 0,
      pending_amount: 0,
    };
  }
  const result: StatsRow = {
    total_customers: Number(r.total_customers ?? 0),
    total_orders: Number(r.total_orders ?? 0),
    total_revenue: Number(r.total_revenue ?? 0),
    active_subscriptions: Number(r.active_subscriptions ?? 0),
    today_deliveries: Number(r.today_deliveries ?? 0),
    today_delivered: Number(r.today_delivered ?? 0),
    monthly_revenue: Number(r.monthly_revenue ?? 0),
    pending_payments: Number(r.pending_payments ?? 0),
    pending_amount: Number(r.pending_amount ?? 0),
  };
  void getCache().set(cacheKey, result, ADMIN_STATS_TTL_SECONDS).catch(() => undefined);
  return result;
}

/** GET /delivery-stats — monthly delivered qty + monthly milk collected. */
export async function getDeliveryStats(tenantId: string) {
  const monthStart = monthStartStr(new Date());
  const rows = rowsOf<{ delivered_qty: number; milk_qty: number }>(await db.execute(sql`
    SELECT
      (SELECT COALESCE(SUM(delivered_qty), 0)::float8 FROM (
        SELECT COALESCE(SUM(actual_quantity), 0)::float8 AS delivered_qty FROM deliveries
        WHERE tenant_id = ${tenantId} AND delivery_date >= ${monthStart}
          AND status = 'delivered' AND deleted_at IS NULL
        UNION ALL
        SELECT COALESCE(SUM(actual_quantity), 0)::float8 AS delivered_qty FROM subscription_deliveries
        WHERE tenant_id = ${tenantId} AND delivery_date >= ${monthStart}
          AND status = 'delivered'
          AND NOT EXISTS (
            SELECT 1 FROM deliveries d
            WHERE d.tenant_id = ${tenantId}
              AND d.reference_id = subscription_deliveries.subscription_id
              AND d.delivery_date = subscription_deliveries.delivery_date
              AND d.delivery_slot = subscription_deliveries.delivery_slot
              AND d.status = 'delivered'
          )
      ) d_all) AS delivered_qty,
      (SELECT COALESCE(SUM(actual_qty), 0)::float8 FROM milk_collections
        WHERE tenant_id = ${tenantId} AND collection_date >= ${monthStart}
          AND status = 'confirmed') AS milk_qty
  `));
  const r = rows[0] ?? { delivered_qty: 0, milk_qty: 0 };
  return {
    monthly: {
      deliveredQty: Number(r.delivered_qty ?? 0),
      milkQty: Number(r.milk_qty ?? 0),
    },
  };
}

export interface AgentStat {
  agent_id: string | null;
  agent_name: string | null;
  agent_phone: string | null;
  total_entries: number;
  delivered: number;
  failed: number;
  manifest_count: number;
  success_rate: number;
}

export interface AreaStat {
  area_id: string | null;
  area_name: string | null;
  total_entries: number;
  delivered: number;
  failed: number;
  manifest_count: number;
  success_rate: number;
}

/** GET /delivery-performance — agent/area success + open complaints + pending returns. */
export async function getDeliveryPerformance(tenantId: string, days = 7) {
  const clamped = Math.max(1, Math.min(90, Math.floor(days) || 7));
  const since = new Date();
  since.setDate(since.getDate() - clamped);
  since.setHours(0, 0, 0, 0);
  const sinceStr = toDateOnlyString(since);

  const [agentResult, areaResult, complaintResult, returnResult] = await Promise.all([
    db.execute(sql`
      SELECT u.id AS agent_id, u.name AS agent_name, u.phone AS agent_phone,
        COUNT(me.id)::int AS total_entries,
        SUM(CASE WHEN me.status = 'delivered' THEN 1 ELSE 0 END)::int AS delivered,
        SUM(CASE WHEN me.status = 'failed' THEN 1 ELSE 0 END)::int AS failed,
        COUNT(DISTINCT m.id)::int AS manifest_count,
        CASE WHEN COUNT(me.id) > 0
          THEN ROUND(SUM(CASE WHEN me.status = 'delivered' THEN 1 ELSE 0 END)::numeric / COUNT(me.id) * 100, 2)::float8
          ELSE 0 END AS success_rate
      FROM manifest_entries me
      JOIN delivery_manifests m ON m.id = me.manifest_id
      LEFT JOIN users u ON u.id = m.agent_id
      WHERE me.tenant_id = ${tenantId} AND m.manifest_date >= ${sinceStr}
      GROUP BY u.id, u.name, u.phone
      ORDER BY success_rate DESC
      LIMIT 20
    `),
    db.execute(sql`
      SELECT a.id AS area_id, a.name AS area_name,
        COUNT(me.id)::int AS total_entries,
        SUM(CASE WHEN me.status = 'delivered' THEN 1 ELSE 0 END)::int AS delivered,
        SUM(CASE WHEN me.status = 'failed' THEN 1 ELSE 0 END)::int AS failed,
        COUNT(DISTINCT m.id)::int AS manifest_count,
        CASE WHEN COUNT(me.id) > 0
          THEN ROUND(SUM(CASE WHEN me.status = 'delivered' THEN 1 ELSE 0 END)::numeric / COUNT(me.id) * 100, 2)::float8
          ELSE 0 END AS success_rate
      FROM manifest_entries me
      JOIN delivery_manifests m ON m.id = me.manifest_id
      LEFT JOIN areas a ON a.id = m.area_id
      WHERE me.tenant_id = ${tenantId} AND m.manifest_date >= ${sinceStr}
      GROUP BY a.id, a.name
      ORDER BY success_rate DESC
    `),
    db.execute(sql`
      SELECT count(*)::int AS total FROM complaints
      WHERE tenant_id = ${tenantId} AND status = 'open'
    `),
    db.execute(sql`
      SELECT count(*)::int AS total FROM returns
      WHERE tenant_id = ${tenantId} AND status = 'requested'
    `),
  ]);
  const agentRows = rowsOf<AgentStat>(agentResult);
  const areaRows = rowsOf<AreaStat>(areaResult);
  const complaintRows = rowsOf<{ total: number }>(complaintResult);
  const returnRows = rowsOf<{ total: number }>(returnResult);

  return {
    days: clamped,
    agentStats: agentRows,
    areaStats: areaRows,
    openComplaints: Number(complaintRows[0]?.total ?? 0),
    pendingReturns: Number(returnRows[0]?.total ?? 0),
  };
}

/** GET /profit-stats — today + month revenue/expenses/profit from the ledger + milk procurement. */
export async function getProfitStats(tenantId: string) {
  const istNow = istToday();
  const today = toDateOnlyString(istNow);
  const monthStart = monthStartStr(istNow);
  const rows = rowsOf<{
    today_revenue: number;
    month_revenue: number;
    today_operating_expenses: number;
    month_operating_expenses: number;
    today_collection_cost: number;
    month_collection_cost: number;
  }>(await db.execute(sql`
    SELECT
      (SELECT COALESCE(SUM(t.amount), 0)::float8 FROM transactions t
        WHERE t.tenant_id = ${tenantId} AND t.party_type = 'customer'
          AND t.txn_type IN ('delivery', 'order')
          AND t.entry_type = 'debit' AND t.status = 'active'
          AND t.effective_date = ${today}
          AND NOT EXISTS (SELECT 1 FROM transactions r WHERE r.voided_by_txn_id = t.id)
      ) AS today_revenue,
      (SELECT COALESCE(SUM(t.amount), 0)::float8 FROM transactions t
        WHERE t.tenant_id = ${tenantId} AND t.party_type = 'customer'
          AND t.txn_type IN ('delivery', 'order')
          AND t.entry_type = 'debit' AND t.status = 'active'
          AND t.effective_date >= ${monthStart}
          AND NOT EXISTS (SELECT 1 FROM transactions r WHERE r.voided_by_txn_id = t.id)
      ) AS month_revenue,
      (SELECT COALESCE(SUM(t.amount), 0)::float8 FROM transactions t
        WHERE t.tenant_id = ${tenantId} AND t.party_type = 'business'
          AND t.txn_type = 'expense' AND t.entry_type = 'debit' AND t.status = 'active'
          AND t.effective_date = ${today}
          AND NOT EXISTS (SELECT 1 FROM transactions r WHERE r.voided_by_txn_id = t.id)
      ) AS today_operating_expenses,
      (SELECT COALESCE(SUM(t.amount), 0)::float8 FROM transactions t
        WHERE t.tenant_id = ${tenantId} AND t.party_type = 'business'
          AND t.txn_type = 'expense' AND t.entry_type = 'debit' AND t.status = 'active'
          AND t.effective_date >= ${monthStart}
          AND NOT EXISTS (SELECT 1 FROM transactions r WHERE r.voided_by_txn_id = t.id)
      ) AS month_operating_expenses,
      (SELECT COALESCE(SUM(mc.actual_qty * mc.rate_per_liter), 0)::float8 FROM milk_collections mc
        WHERE mc.tenant_id = ${tenantId} AND mc.status = 'confirmed'
          AND mc.collection_date = ${today}
      ) AS today_collection_cost,
      (SELECT COALESCE(SUM(mc.actual_qty * mc.rate_per_liter), 0)::float8 FROM milk_collections mc
        WHERE mc.tenant_id = ${tenantId} AND mc.status = 'confirmed'
          AND mc.collection_date >= ${monthStart}
      ) AS month_collection_cost
  `));
  const r = rows[0] ?? {
    today_revenue: 0,
    month_revenue: 0,
    today_operating_expenses: 0,
    month_operating_expenses: 0,
    today_collection_cost: 0,
    month_collection_cost: 0,
  };
  const todayRevenue = Math.round(Number(r.today_revenue ?? 0) * 100) / 100;
  const monthRevenue = Math.round(Number(r.month_revenue ?? 0) * 100) / 100;
  const todayOperatingExpenses = Math.round(Number(r.today_operating_expenses ?? 0) * 100) / 100;
  const monthOperatingExpenses = Math.round(Number(r.month_operating_expenses ?? 0) * 100) / 100;
  const todayCollectionCost = Math.round(Number(r.today_collection_cost ?? 0) * 100) / 100;
  const monthCollectionCost = Math.round(Number(r.month_collection_cost ?? 0) * 100) / 100;
  const todayExpenses = Math.round((todayOperatingExpenses + todayCollectionCost) * 100) / 100;
  const monthExpenses = Math.round((monthOperatingExpenses + monthCollectionCost) * 100) / 100;
  return {
    today: {
      revenue: todayRevenue,
      expenses: todayExpenses,
      operatingExpenses: todayOperatingExpenses,
      collectionCost: todayCollectionCost,
      profit: Math.round((todayRevenue - todayExpenses) * 100) / 100,
    },
    month: {
      revenue: monthRevenue,
      expenses: monthExpenses,
      operatingExpenses: monthOperatingExpenses,
      collectionCost: monthCollectionCost,
      profit: Math.round((monthRevenue - monthExpenses) * 100) / 100,
    },
  };
}
