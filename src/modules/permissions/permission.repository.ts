import { and, asc, eq, inArray } from 'drizzle-orm';
import { db } from '../../shared/db/client.js';
import type { DBOrTx } from '../../shared/types/index.js';
import { rolePermissions, tenants } from '../../shared/db/schema/index.js';
import type { DeliveryRole } from '../../shared/db/schema/enums.js';
import type { TenantSettings } from '../../shared/db/schema/tenants.js';

export async function findByRole(tenantId: string, role: DeliveryRole, dbOrTx: DBOrTx = db) {
  const rows = await (dbOrTx as typeof db)
    .select()
    .from(rolePermissions)
    .where(
      and(eq(rolePermissions.tenantId, tenantId), eq(rolePermissions.role, role)),
    )
    .limit(1);
  return rows[0];
}

export async function listRoles(tenantId: string, dbOrTx: DBOrTx = db) {
  return (dbOrTx as typeof db)
    .select()
    .from(rolePermissions)
    .where(eq(rolePermissions.tenantId, tenantId));
}

export async function upsertRole(
  tenantId: string,
  role: DeliveryRole,
  permissions: string[],
  updatedById?: string | null,
  dbOrTx: DBOrTx = db,
) {
  const existing = await findByRole(tenantId, role, dbOrTx);
  if (existing) {
    const rows = await (dbOrTx as typeof db)
      .update(rolePermissions)
      .set({ permissions, updatedById: updatedById ?? null, updatedAt: new Date() })
      .where(eq(rolePermissions.id, existing.id))
      .returning();
    return rows[0]!;
  }
  const rows = await (dbOrTx as typeof db)
    .insert(rolePermissions)
    .values({ tenantId, role, permissions, updatedById: updatedById ?? null })
    .returning();
  return rows[0]!;
}

export async function deleteRole(tenantId: string, role: DeliveryRole, dbOrTx: DBOrTx = db) {
  const rows = await (dbOrTx as typeof db)
    .delete(rolePermissions)
    .where(
      and(eq(rolePermissions.tenantId, tenantId), eq(rolePermissions.role, role)),
    )
    .returning({ id: rolePermissions.id });
  return rows[0];
}

export async function listTenantIdsForBackfill(
  tenantIds?: string[],
  dbOrTx: DBOrTx = db,
): Promise<string[]> {
  const query = (dbOrTx as typeof db)
    .select({ id: tenants.id })
    .from(tenants);
  const rows = await (tenantIds ? query.where(inArray(tenants.id, tenantIds)) : query)
    .orderBy(asc(tenants.id));
  return rows.map((row) => row.id);
}

export async function lockTenantForBackfill(tenantId: string, dbOrTx: DBOrTx) {
  const rows = await (dbOrTx as typeof db)
    .select({ id: tenants.id, tenantSettings: tenants.tenantSettings })
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .for('update');
  return rows[0];
}

export async function listRolesForUpdate(tenantId: string, dbOrTx: DBOrTx) {
  return (dbOrTx as typeof db)
    .select()
    .from(rolePermissions)
    .where(eq(rolePermissions.tenantId, tenantId))
    .for('update');
}

export async function updateRolePermissionsRow(
  tenantId: string,
  id: string,
  permissions: string[],
  dbOrTx: DBOrTx,
) {
  const rows = await (dbOrTx as typeof db)
    .update(rolePermissions)
    .set({ permissions, updatedAt: new Date() })
    .where(and(eq(rolePermissions.tenantId, tenantId), eq(rolePermissions.id, id)))
    .returning();
  return rows[0];
}

export async function updateTenantSettings(
  tenantId: string,
  tenantSettings: TenantSettings,
  dbOrTx: DBOrTx,
) {
  const rows = await (dbOrTx as typeof db)
    .update(tenants)
    .set({ tenantSettings, updatedAt: new Date() })
    .where(eq(tenants.id, tenantId))
    .returning({ id: tenants.id });
  return rows[0];
}
