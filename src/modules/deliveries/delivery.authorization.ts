import { createMiddleware } from 'hono/factory';
import { idempotency } from '../../shared/middleware/idempotency.js';
import type { SQL, SQLWrapper } from 'drizzle-orm';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../../shared/db/client.js';
import { areas, rolePermissions, tenants, users } from '../../shared/db/schema/index.js';
import { DEFAULT_ROLE_PERMISSIONS, DELIVERY_ROLES, PERMISSIONS, type PermissionKey } from '../../shared/constants/permissions.js';
import { AppError } from '../../shared/middleware/errorHandler.js';
import type { AuthUser, DBOrTx, HonoEnv } from '../../shared/types/index.js';
import type { DeliveryRole } from '../../shared/db/schema/enums.js';
import { findOrderById } from '../orders/order.repository.js';
import { findSubscriptionById } from '../subscriptions/subscription.repository.js';

export async function assertOperationalActor(
  tenantId: string,
  actor: AuthUser,
  permission: PermissionKey,
  dbOrTx: DBOrTx = db,
) {
  if (!actor?.id || actor.tenantId !== tenantId ||
      (actor.role !== 'admin' && !DELIVERY_ROLES.has(actor.role))) {
    throw new AppError('Forbidden', 403);
  }
  const [account] = await dbOrTx.select({ isActive: users.isActive, role: users.role }).from(users)
    .innerJoin(tenants, and(eq(tenants.id, users.tenantId), eq(tenants.isActive, true)))
    .where(and(eq(users.id, actor.id), eq(users.tenantId, tenantId), isNull(users.deletedAt)))
    .for('share');
  if (!account?.isActive || account.role !== actor.role) throw new AppError('Forbidden', 403);
  if (actor.role === 'admin') return;
  const configured = await dbOrTx.select({ permissions: rolePermissions.permissions })
    .from(rolePermissions)
    .where(and(eq(rolePermissions.tenantId, tenantId), eq(rolePermissions.role, actor.role as DeliveryRole)))
    .for('share');
  const permissions = configured.length ? configured.map((row) => row.permissions) : [DEFAULT_ROLE_PERMISSIONS[actor.role] ?? []];
  if (!permissions.every((keys) => keys.includes(permission))) throw new AppError('Insufficient permissions', 403);
}

type ScopeValue = SQLWrapper | string | null;
interface DeliveryScope {
  customerId: ScopeValue;
  type: ScopeValue;
  referenceId: ScopeValue;
  deliveryDate: ScopeValue;
  deliverySlot: ScopeValue;
}

// Order-level assignment takes precedence. Otherwise an exact manifest assignment
// or the active area assigned to the actor authorizes the resource. Every join
// verifies tenant and customer identity, including historical manifest entries.
export function deliveryAssignmentCondition(tenantId: string, actor: AuthUser, target: DeliveryScope, lockAssignments = false): SQL {
  const { customerId, type, referenceId, deliveryDate, deliverySlot } = target;
  const areaMatch = (area: SQL) => sql`exists (
    select 1 from areas a where a.tenant_id = ${tenantId} and a.id = ${area}
      and a.assigned_agent_id = ${actor.id} and a.is_active = true and a.deleted_at is null
      ${lockAssignments ? sql`for share of a` : sql``}
  )`;
  const manifestMatch = (ref: SQL, kind: string, configuredSlot: SQL) => sql`exists (
    select 1 from manifest_entries me join delivery_manifests m
      on m.id = me.manifest_id and m.tenant_id = me.tenant_id
    where me.tenant_id = ${tenantId} and me.customer_id = c.id
      and me.entry_type = ${kind} and me.reference_id = ${referenceId}::uuid
      and ${ref} = ${referenceId}::uuid
      and m.agent_id = ${actor.id} and m.manifest_date = ${deliveryDate}::date
      and (coalesce(${deliverySlot}::text, ${configuredSlot}::text) is null
        or m.delivery_slot::text = coalesce(${deliverySlot}::text, ${configuredSlot}::text))
      ${lockAssignments ? sql`for share of m, me` : sql``}
  )`;
  return sql`exists (
    select 1 from users c where c.tenant_id = ${tenantId}
      and c.id = ${customerId}::uuid and c.role = 'customer' and c.deleted_at is null
      and (
        (${type}::text = 'instant' and ${referenceId}::uuid is null
          and ${areaMatch(sql`c.assigned_area_id`)})
        or (${type}::text = 'subscription' and exists (
          select 1 from subscriptions s where s.tenant_id = c.tenant_id
            and s.id = ${referenceId}::uuid and s.user_id = c.id
            and (${areaMatch(sql`coalesce(s.area_id, c.assigned_area_id)`)}
              or ${manifestMatch(sql`me.subscription_id`, 'subscription', sql`s.delivery_slot`)})
        ))
        or (${type}::text = 'order' and exists (
          select 1 from orders o where o.tenant_id = c.tenant_id
            and o.id = ${referenceId}::uuid and o.user_id = c.id
            and (o.assigned_agent_id = ${actor.id} or
              (o.assigned_agent_id is null and
                (${areaMatch(sql`coalesce(o.area_id, c.assigned_area_id)`)}
                  or ${manifestMatch(sql`me.order_id`, 'order', sql`o.delivery_slot`)})))
        ))
      )
  )`;
}

// Batch board assignment checks to avoid a database round trip per delivery.
export async function assignedDeliveryIndexes(
  tenantId: string,
  actor: AuthUser,
  targets: Array<{ customerId: string; type: 'subscription' | 'order'; referenceId: string; deliveryDate: string; deliverySlot: string | null }>,
  dbOrTx: DBOrTx,
  lockAssignments = false,
): Promise<Set<number>> {
  const allowed = new Set<number>();
  for (let offset = 0; offset < targets.length; offset += 500) {
    const values = targets.slice(offset, offset + 500).map((target, index) => sql`(
      ${offset + index}::int, ${target.customerId}::uuid, ${target.type}::text,
      ${target.referenceId}::uuid, ${target.deliveryDate}::date, ${target.deliverySlot}::text
    )`);
    const result = await dbOrTx.execute(sql`
      select target.idx from (values ${sql.join(values, sql`, `)})
        as target(idx, customer_id, type, reference_id, delivery_date, delivery_slot)
      where ${deliveryAssignmentCondition(tenantId, actor, {
        customerId: sql`target.customer_id`, type: sql`target.type`, referenceId: sql`target.reference_id`,
        deliveryDate: sql`target.delivery_date`, deliverySlot: sql`target.delivery_slot`,
      }, lockAssignments)}
    `);
    for (const row of result.rows) allowed.add(Number(row.idx));
  }
  return allowed;
}

export async function assertDeliveryAssignment(
  tenantId: string,
  actor: AuthUser,
  target: { customerId: string; type: string; referenceId?: string | null; deliveryDate: string; deliverySlot?: string | null },
  dbOrTx: DBOrTx,
  lockAssignment = false,
) {
  const customerQuery = dbOrTx.select({ id: users.id }).from(users)
    .where(and(eq(users.tenantId, tenantId), eq(users.id, target.customerId), eq(users.role, 'customer'), isNull(users.deletedAt)));
  // Lock the customer before inventory/ledger writes so changes to the
  // customer's fallback area cannot race an authorized mutation.
  const [customer] = await (lockAssignment ? customerQuery.for('no key update') : customerQuery);
  if (!customer) throw new AppError('Customer not found', 404);
  if (target.type === 'subscription' || target.type === 'order') {
    if (!target.referenceId) throw new AppError('Delivery reference is required', 422);
    const resource = target.type === 'subscription'
      ? await findSubscriptionById(tenantId, target.referenceId, dbOrTx)
      : await findOrderById(tenantId, target.referenceId, dbOrTx);
    if (!resource) throw new AppError('Delivery reference not found', 404);
    if (resource.userId !== target.customerId) throw new AppError('Delivery reference does not belong to customer', 403);
  } else if (target.type !== 'instant' || target.referenceId) {
    throw new AppError('Invalid delivery reference', 422);
  }
  if (actor.role === 'admin') return;
  const result = await dbOrTx.execute(sql`select ${deliveryAssignmentCondition(tenantId, actor, {
    ...target, referenceId: target.referenceId ?? null, deliverySlot: target.deliverySlot ?? null,
  }, lockAssignment)} as allowed`);
  if (!result.rows[0]?.allowed) throw new AppError('Delivery is outside your assignment', 403);
}

export async function assertAssignedArea(tenantId: string, actor: AuthUser, areaId: string | null | undefined, dbOrTx: DBOrTx) {
  if (!areaId) {
    if (actor.role === 'admin') return null;
    const assigned = await dbOrTx.select({ id: areas.id }).from(areas)
      .where(and(eq(areas.tenantId, tenantId), eq(areas.assignedAgentId, actor.id),
        eq(areas.isActive, true), isNull(areas.deletedAt))).limit(2).for('share');
    if (assigned.length !== 1) throw new AppError('Select an assigned area', 403);
    return assigned[0].id;
  }
  const [area] = await dbOrTx.select().from(areas)
    .where(and(eq(areas.tenantId, tenantId), eq(areas.id, areaId), eq(areas.isActive, true), isNull(areas.deletedAt))).for('share');
  if (!area) throw new AppError('Area not found', 404);
  if (actor.role !== 'admin' && area.assignedAgentId !== actor.id) throw new AppError('Area is outside your assignment', 403);
  return area.id;
}

export const DELIVERY_CAPABILITIES = {
  view: PERMISSIONS.DELIVERY_BOARD_VIEW,
  fulfill: PERMISSIONS.DELIVERY_FULFILL,
  instant: PERMISSIONS.DELIVERY_INSTANT,
  correct: PERMISSIONS.DELIVERY_CORRECT,
  reschedule: PERMISSIONS.DELIVERY_RESCHEDULE,
  cancel: PERMISSIONS.DELIVERY_CANCEL,
  confirm: PERMISSIONS.DELIVERY_CONFIRM,
} as const;

// The actor has already passed fulfillment and assignment checks. A completed
// occurrence is a state conflict for a fulfiller, not an authorization failure.
export async function assertCorrectionOrConflict(tenantId: string, actor: AuthUser, dbOrTx: DBOrTx) {
  try {
    await assertOperationalActor(tenantId, actor, DELIVERY_CAPABILITIES.correct, dbOrTx);
  } catch (error) {
    if (error instanceof AppError && error.status === 403) {
      throw new AppError('Delivery outcome already recorded', 409, 'DELIVERY_ALREADY_COMPLETED');
    }
    throw error;
  }
}

export const END_OF_DAY_FAILURE = Symbol('end-of-day-failure');
export type EndOfDayFailureActor = { kind: typeof END_OF_DAY_FAILURE; tenantId: string; manifestId: string; entryId: string };
export type LegacyDeliveryActor = AuthUser | EndOfDayFailureActor;

export async function authorizeLegacyOutcome(
  tenantId: string, actor: LegacyDeliveryActor, target: {
    customerId: string; type: 'subscription' | 'order'; referenceId: string; deliveryDate: string; deliverySlot?: string | null;
    status: string;
  }, dbOrTx: DBOrTx,
): Promise<string | null> {
  if (!actor) throw new AppError('Forbidden', 403);
  if ('kind' in actor && actor.kind === END_OF_DAY_FAILURE) {
    if (actor.tenantId !== tenantId || target.status !== 'failed') throw new AppError('Forbidden', 403);
    const result = await dbOrTx.execute(sql`select exists (
      select 1 from manifest_entries e join delivery_manifests m
        on m.id = e.manifest_id and m.tenant_id = e.tenant_id
      where m.tenant_id = ${tenantId} and m.id = ${actor.manifestId}
        and e.id = ${actor.entryId} and e.status = 'pending'
        and e.customer_id = ${target.customerId} and e.reference_id = ${target.referenceId}
        and e.entry_type = ${target.type} and m.manifest_date = ${target.deliveryDate}
        and (${target.deliverySlot ?? null}::text is null or m.delivery_slot::text = ${target.deliverySlot ?? null}::text)
    ) as allowed`);
    if (!result.rows[0]?.allowed) throw new AppError('Forbidden', 403);
    return null;
  }
  if (!('id' in actor)) throw new AppError('Forbidden', 403);
  await assertOperationalActor(tenantId, actor, DELIVERY_CAPABILITIES.fulfill, dbOrTx);
  await assertDeliveryAssignment(tenantId, actor, target, dbOrTx, true);
  return actor.id;
}

// Preserve the existing short HTTP retry cache, but validate the current account
// before lookup and reauthorize cached resource data before returning it.
export const operationalReplay = (capability: PermissionKey | 'outcome') =>
  createMiddleware<HonoEnv>(async (c, next) => {
    const actor = c.get('user');
    const body = c.get('body') as { type?: string; paymentReceived?: unknown } | undefined;
    const permission = capability === 'outcome'
      ? (body?.type === 'instant' ? DELIVERY_CAPABILITIES.instant : DELIVERY_CAPABILITIES.fulfill)
      : capability;
    await assertOperationalActor(actor.tenantId, actor, permission);
    if (body?.paymentReceived) {
      await assertOperationalActor(actor.tenantId, actor, PERMISSIONS.COLLECTION_RECORD);
    }
    let executed = false;
    const replay = await idempotency(c, async () => {
      executed = true;
      await next();
    });
    if (executed || !(replay instanceof Response) || !replay.ok) return replay;
    const { data } = await replay.clone().json() as {
      data?: { delivery?: {
        customerId?: string; subscriptionId?: string; type?: string; referenceId?: string | null;
        deliveryDate: string; deliverySlot?: string | null; rescheduledFromId?: string | null;
      }; order?: { id: string; userId: string; deliveryDate: string | null; deliverySlot: string | null }; attempt?: { attemptDate: string }; userId?: string };
    };
    if (data?.delivery) {
      const delivery = data.delivery;
      const customerId = delivery.customerId ?? data.userId;
      if (!customerId) throw new AppError('Delivery replay could not be authorized', 403);
      await assertDeliveryAssignment(actor.tenantId, actor, {
        customerId,
        type: delivery.type ?? 'subscription', referenceId: delivery.referenceId ?? delivery.subscriptionId,
        deliveryDate: delivery.deliveryDate, deliverySlot: delivery.deliverySlot,
      }, db);
      if (delivery.rescheduledFromId) {
        const { findDeliveryById } = await import('./delivery.repository.js');
        const original = await findDeliveryById(actor.tenantId, delivery.rescheduledFromId);
        if (!original) throw new AppError('Delivery not found', 404);
        await assertDeliveryAssignment(actor.tenantId, actor, original, db);
      }
    } else if (data?.order) {
      await assertDeliveryAssignment(actor.tenantId, actor, {
        customerId: data.order.userId, type: 'order', referenceId: data.order.id,
        deliveryDate: data.attempt?.attemptDate ?? data.order.deliveryDate ?? new Date().toISOString().slice(0, 10),
        deliverySlot: data.order.deliverySlot,
      }, db);
    } else {
      throw new AppError('Delivery replay could not be authorized', 403);
    }
    return replay;
  });
