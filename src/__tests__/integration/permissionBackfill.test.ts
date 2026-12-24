import { expect, it } from 'vitest';
import { dbOnly, tenantSlug } from './helpers.js';

dbOnly('role permission backfill', () => {
  const registerTenant = async (slug: string) => {
    const { TenantService } = await import('../../modules/tenants/tenant.service.js');
    return TenantService.register({
      name: `Backfill ${slug}`,
      slug,
      adminName: 'Admin',
      adminEmail: `admin-${slug}@test.local`,
      adminPhone: '9876543210',
      adminPassword: 'password123',
    });
  };

  it('appends only delivery.fulfill to existing custom role rows and preserves settings', async () => {
    const { eq } = await import('drizzle-orm');
    const { db } = await import('../../shared/db/client.js');
    const { rolePermissions, tenants } = await import('../../shared/db/schema/index.js');
    const { backfillRolePermissions, getMyPermissions } = await import('../../modules/permissions/permission.service.js');
    const { DEFAULT_ROLE_PERMISSIONS, PERMISSIONS, PERMISSION_BACKFILL_VERSION } = await import('../../shared/constants/permissions.js');
    const reg = await registerTenant(tenantSlug());
    const tenantId = reg.tenant.id;
    await db.update(tenants).set({
      tenantSettings: { returnWindowMs: 12345, whatsappEvents: { payment_received: false } },
    }).where(eq(tenants.id, tenantId));
    const legacyAgent = ['profile.view', 'delivery_board.view', 'manifest.update'];
    const legacyDelivery = ['customer.view_basic', 'profile.view'];
    await db.insert(rolePermissions).values([
      { tenantId, role: 'agent', permissions: legacyAgent },
      { tenantId, role: 'delivery', permissions: legacyDelivery },
    ]);

    const summary = await backfillRolePermissions({ tenantIds: [tenantId] });
    expect(summary).toEqual({ tenantsScanned: 1, tenantsUpdated: 1, rolesUpdated: 2 });

    const rows = await db.select().from(rolePermissions).where(eq(rolePermissions.tenantId, tenantId));
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.role === 'agent')!.permissions).toEqual([...legacyAgent, PERMISSIONS.DELIVERY_FULFILL]);
    expect(rows.find((row) => row.role === 'delivery')!.permissions).toEqual([...legacyDelivery, PERMISSIONS.DELIVERY_FULFILL]);
    for (const row of rows) {
      expect(row.permissions).not.toContain(PERMISSIONS.DELIVERY_INSTANT);
      expect(row.permissions).not.toContain(PERMISSIONS.DELIVERY_CORRECT);
      expect(row.permissions).not.toContain(PERMISSIONS.DELIVERY_RESCHEDULE);
      expect(row.permissions).not.toContain(PERMISSIONS.DELIVERY_CANCEL);
      expect(row.permissions).not.toContain(PERMISSIONS.DELIVERY_CONFIRM);
    }
    const [tenant] = await db.select().from(tenants).where(eq(tenants.id, tenantId));
    expect(tenant!.tenantSettings).toEqual({
      returnWindowMs: 12345,
      whatsappEvents: { payment_received: false },
      permissionBackfillVersion: PERMISSION_BACKFILL_VERSION,
    });
    expect(await getMyPermissions('agent', tenantId)).toEqual([...legacyAgent, PERMISSIONS.DELIVERY_FULFILL]);
    expect(await getMyPermissions('delivery_partner', tenantId)).toEqual(DEFAULT_ROLE_PERMISSIONS.delivery_partner);
  });

  it('marks tenants without role rows without creating them', async () => {
    const { eq } = await import('drizzle-orm');
    const { db } = await import('../../shared/db/client.js');
    const { rolePermissions, tenants } = await import('../../shared/db/schema/index.js');
    const { backfillRolePermissions, getMyPermissions } = await import('../../modules/permissions/permission.service.js');
    const { DEFAULT_ROLE_PERMISSIONS, PERMISSIONS, PERMISSION_BACKFILL_VERSION } = await import('../../shared/constants/permissions.js');
    const { tenant } = await registerTenant(tenantSlug());

    const summary = await backfillRolePermissions({ tenantIds: [tenant.id] });
    expect(summary).toEqual({ tenantsScanned: 1, tenantsUpdated: 1, rolesUpdated: 0 });
    expect(await db.select().from(rolePermissions).where(eq(rolePermissions.tenantId, tenant.id))).toHaveLength(0);
    const [stored] = await db.select().from(tenants).where(eq(tenants.id, tenant.id));
    expect(stored!.tenantSettings).toMatchObject({ permissionBackfillVersion: PERMISSION_BACKFILL_VERSION });
    for (const role of ['agent', 'delivery', 'delivery_partner'] as const) {
      expect(await getMyPermissions(role, tenant.id)).toEqual(DEFAULT_ROLE_PERMISSIONS[role]);
      expect(await getMyPermissions(role, tenant.id)).toContain(PERMISSIONS.DELIVERY_FULFILL);
    }
  });

  it('is idempotent and does not re-add a permission removed after the marker is set', async () => {
    const { and, eq } = await import('drizzle-orm');
    const { db } = await import('../../shared/db/client.js');
    const { rolePermissions, tenants } = await import('../../shared/db/schema/index.js');
    const { backfillRolePermissions } = await import('../../modules/permissions/permission.service.js');
    const { PERMISSIONS } = await import('../../shared/constants/permissions.js');
    const { tenant } = await registerTenant(tenantSlug());
    await db.insert(rolePermissions).values({ tenantId: tenant.id, role: 'agent', permissions: ['profile.view'] });
    const first = await backfillRolePermissions({ tenantIds: [tenant.id] });
    expect(first.tenantsUpdated).toBe(1);
    const [rowAfterFirst] = await db.select().from(rolePermissions)
      .where(and(eq(rolePermissions.tenantId, tenant.id), eq(rolePermissions.role, 'agent')));
    const [tenantAfterFirst] = await db.select().from(tenants).where(eq(tenants.id, tenant.id));

    const second = await backfillRolePermissions({ tenantIds: [tenant.id] });
    expect(second).toEqual({ tenantsScanned: 1, tenantsUpdated: 0, rolesUpdated: 0 });
    const [rowAfterSecond] = await db.select().from(rolePermissions)
      .where(and(eq(rolePermissions.tenantId, tenant.id), eq(rolePermissions.role, 'agent')));
    const [tenantAfterSecond] = await db.select().from(tenants).where(eq(tenants.id, tenant.id));
    expect(rowAfterSecond).toEqual(rowAfterFirst);
    expect(tenantAfterSecond).toEqual(tenantAfterFirst);

    await db.update(rolePermissions).set({ permissions: ['profile.view'] })
      .where(and(eq(rolePermissions.tenantId, tenant.id), eq(rolePermissions.role, 'agent')));
    const third = await backfillRolePermissions({ tenantIds: [tenant.id] });
    expect(third).toEqual({ tenantsScanned: 1, tenantsUpdated: 0, rolesUpdated: 0 });
    const [rowAfterRemoval] = await db.select().from(rolePermissions)
      .where(and(eq(rolePermissions.tenantId, tenant.id), eq(rolePermissions.role, 'agent')));
    expect(rowAfterRemoval!.permissions).toEqual(['profile.view']);
    expect(rowAfterRemoval!.permissions).not.toContain(PERMISSIONS.DELIVERY_FULFILL);
  });

  it('applies once under concurrent startup runs', async () => {
    const { and, eq } = await import('drizzle-orm');
    const { db } = await import('../../shared/db/client.js');
    const { rolePermissions, tenants } = await import('../../shared/db/schema/index.js');
    const { backfillRolePermissions } = await import('../../modules/permissions/permission.service.js');
    const { PERMISSIONS, PERMISSION_BACKFILL_VERSION } = await import('../../shared/constants/permissions.js');
    const { tenant } = await registerTenant(tenantSlug());
    await db.insert(rolePermissions).values({ tenantId: tenant.id, role: 'delivery', permissions: ['profile.view'] });

    const results = await Promise.all([
      backfillRolePermissions({ tenantIds: [tenant.id] }),
      backfillRolePermissions({ tenantIds: [tenant.id] }),
    ]);
    expect(results.reduce((total, result) => total + result.tenantsUpdated, 0)).toBe(1);
    expect(results.reduce((total, result) => total + result.rolesUpdated, 0)).toBe(1);
    const [row] = await db.select().from(rolePermissions)
      .where(and(eq(rolePermissions.tenantId, tenant.id), eq(rolePermissions.role, 'delivery')));
    expect(row!.permissions).toEqual(['profile.view', PERMISSIONS.DELIVERY_FULFILL]);
    expect(row!.permissions.filter((permission) => permission === PERMISSIONS.DELIVERY_FULFILL)).toHaveLength(1);
    const [stored] = await db.select().from(tenants).where(eq(tenants.id, tenant.id));
    expect(stored!.tenantSettings.permissionBackfillVersion).toBe(PERMISSION_BACKFILL_VERSION);
  });
});
