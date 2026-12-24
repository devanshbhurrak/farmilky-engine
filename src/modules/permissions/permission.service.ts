import { sql } from 'drizzle-orm';
import { withTransaction } from '../../shared/db/transaction.js';
import type { AuthUser } from '../../shared/types/index.js';
import { assertOperationalActor, DELIVERY_CAPABILITIES } from '../deliveries/delivery.authorization.js';
import {
  ALL_PERMISSIONS,
  DEFAULT_ROLE_PERMISSIONS,
  DELIVERY_ROLES,
  PERMISSION_BACKFILL_ADDITIONS,
  PERMISSION_BACKFILL_VERSION,
  PERMISSION_META,
} from '../../shared/constants/permissions.js';
import { getCache } from '../../shared/cache/index.js';
import { AppError } from '../../shared/middleware/errorHandler.js';
import {
  deleteRole,
  findByRole,
  listRoles,
  listRolesForUpdate,
  listTenantIdsForBackfill,
  lockTenantForBackfill,
  updateRolePermissionsRow,
  updateTenantSettings,
  upsertRole,
} from './permission.repository.js';
import type { DeliveryRole } from '../../shared/db/schema/enums.js';
import type { TenantSettings } from '../../shared/db/schema/tenants.js';

const MANAGED_ROLES = ['agent', 'delivery', 'delivery_partner'] as const;

function permsCacheKey(tenantId: string, role: string): string {
  return `perms:${tenantId}:${role}`;
}

export async function getMyPermissions(role: string, tenantId: string): Promise<string[]> {
  if (role === 'admin') return ['*'];
  if (!DELIVERY_ROLES.has(role as DeliveryRole)) return [];
  const row = await findByRole(tenantId, role as DeliveryRole);
  return row?.permissions ?? DEFAULT_ROLE_PERMISSIONS[role as DeliveryRole] ?? [];
}

export function getRegistry() {
  return {
    permissions: ALL_PERMISSIONS,
    meta: PERMISSION_META,
    registry: ALL_PERMISSIONS.map((key) => ({
      key,
      label: PERMISSION_META[key]?.label ?? key,
      group: PERMISSION_META[key]?.group ?? 'Other',
    })),
  };
}

export async function getRolePermissions(tenantId: string, role: DeliveryRole): Promise<string[]> {
  const row = await findByRole(tenantId, role);
  return row?.permissions ?? DEFAULT_ROLE_PERMISSIONS[role] ?? [];
}

export async function getRoles(tenantId: string) {
  const rows = await listRoles(tenantId);
  const byRole = new Map(rows.map((r) => [r.role, r]));
  const result: Array<{ role: string; permissions: string[] }> = [];
  for (const role of MANAGED_ROLES) {
    const existing = byRole.get(role);
    if (existing) {
      result.push({ role, permissions: existing.permissions });
      continue;
    }
    // Lazy-seed defaults on first admin view.
    const defaults = DEFAULT_ROLE_PERMISSIONS[role] ?? [];
    await upsertRole(tenantId, role, [...defaults]);
    result.push({ role, permissions: defaults });
  }
  return result;
}

export async function updateRole(
  tenantId: string,
  role: DeliveryRole,
  permissions: string[],
  actor: AuthUser,
) {
  const unknown = permissions.filter((p) => !ALL_PERMISSIONS.includes(p));
  if (unknown.length > 0) {
    throw new AppError(`Unknown permissions: ${unknown.join(', ')}`, 400);
  }
  const row = await withTransaction(async (t) => {
    if (actor?.role !== 'admin') throw new AppError('Forbidden', 403);
    await assertOperationalActor(tenantId, actor, DELIVERY_CAPABILITIES.view, t);
    return upsertRole(tenantId, role, [...new Set(permissions)], actor.id, t);
  });
  await getCache().del(permsCacheKey(tenantId, role));
  return { role: row.role, permissions: row.permissions };
}

export async function resetRole(tenantId: string, role: DeliveryRole, actor: AuthUser) {
  await withTransaction(async (t) => {
    if (actor?.role !== 'admin') throw new AppError('Forbidden', 403);
    await assertOperationalActor(tenantId, actor, DELIVERY_CAPABILITIES.view, t);
    await deleteRole(tenantId, role, t);
  });
  await getCache().del(permsCacheKey(tenantId, role));
  return { role, permissions: DEFAULT_ROLE_PERMISSIONS[role] ?? [] };
}

export interface PermissionBackfillSummary {
  tenantsScanned: number;
  tenantsUpdated: number;
  rolesUpdated: number;
}

function asTenantSettings(value: unknown): TenantSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return { ...(value as TenantSettings) };
}

/**
 * Versioned, idempotent migration of existing tenant role rows. Locks each
 * tenant row so concurrent server/worker startups apply the additions once,
 * preserves custom permission arrays/order, and never creates missing role
 * rows (those use the current defaults lazily). The tenant marker prevents
 * re-adding a permission after an administrator intentionally removes it.
 */
export async function backfillRolePermissions(
  options: { tenantIds?: string[] } = {},
): Promise<PermissionBackfillSummary> {
  const tenantIds = await listTenantIdsForBackfill(options.tenantIds);
  const summary: PermissionBackfillSummary = {
    tenantsScanned: tenantIds.length,
    tenantsUpdated: 0,
    rolesUpdated: 0,
  };

  for (const tenantId of tenantIds) {
    const result = await withTransaction(async (t) => {
      const tenant = await lockTenantForBackfill(tenantId, t);
      if (!tenant) return { updated: false, rolesUpdated: 0 };
      const settings = asTenantSettings(tenant.tenantSettings);
      if ((settings.permissionBackfillVersion ?? 0) >= PERMISSION_BACKFILL_VERSION) {
        return { updated: false, rolesUpdated: 0 };
      }

      await t.execute(sql`SELECT set_config('app.tenant_id', ${tenantId}, true)`);
      const rows = await listRolesForUpdate(tenantId, t);
      let rolesUpdated = 0;
      for (const row of rows) {
        const additions = PERMISSION_BACKFILL_ADDITIONS.filter((permission) => !row.permissions.includes(permission));
        if (additions.length === 0) continue;
        await updateRolePermissionsRow(tenantId, row.id, [...row.permissions, ...additions], t);
        rolesUpdated++;
      }

      await updateTenantSettings(
        tenantId,
        { ...settings, permissionBackfillVersion: PERMISSION_BACKFILL_VERSION },
        t,
      );
      return { updated: true, rolesUpdated };
    });

    if (result.updated) {
      summary.tenantsUpdated++;
      summary.rolesUpdated += result.rolesUpdated;
    }
  }
  return summary;
}
