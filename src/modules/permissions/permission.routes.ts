import { Hono } from 'hono';
import { createMiddleware } from 'hono/factory';
import { adminOnly } from '../../shared/middleware/adminOnly.js';
import { auth } from '../../shared/middleware/auth.js';
import { tenant } from '../../shared/middleware/tenant.js';
import { validateBody, validateParams } from '../../shared/middleware/validate.js';
import type { HonoEnv } from '../../shared/types/index.js';
import { assertOperationalActor, DELIVERY_CAPABILITIES } from '../deliveries/delivery.authorization.js';
import {
  getMyPermissionsController,
  getRegistryController,
  getRolePermissionsController,
  listPermissionAssignmentsController,
  listRolesController,
  resetRoleController,
  setUserPermissionsController,
  updateRoleController,
} from './permission.controller.js';
import { roleParamSchema, updateRoleSchema, userIdParamSchema } from './permission.schema.js';

export const permissionRoutes = new Hono<HonoEnv>();

const currentAdministrator = createMiddleware<HonoEnv>(async (c, next) => {
  const actor = c.get('user');
  await assertOperationalActor(actor.tenantId, actor, DELIVERY_CAPABILITIES.view);
  await next();
});

// List all user-level permission assignments (returns empty until per-user
// overrides are implemented in the data layer).
permissionRoutes.get('/', auth, tenant, adminOnly, currentAdministrator, listPermissionAssignmentsController);
permissionRoutes.get('/my', auth, tenant, getMyPermissionsController);
permissionRoutes.get('/registry', auth, tenant, adminOnly, currentAdministrator, getRegistryController);
permissionRoutes.get('/roles', auth, tenant, adminOnly, currentAdministrator, listRolesController);
// Get permissions for a specific role — must be registered before the PUT /:role to avoid shadowing
permissionRoutes.get(
  '/roles/:role',
  auth,
  tenant,
  adminOnly,
  currentAdministrator,
  validateParams(roleParamSchema),
  getRolePermissionsController,
);
permissionRoutes.put(
  '/roles/:role',
  auth,
  tenant,
  adminOnly,
  validateParams(roleParamSchema),
  validateBody(updateRoleSchema),
  updateRoleController,
);
permissionRoutes.post(
  '/roles/:role/reset',
  auth,
  tenant,
  adminOnly,
  validateParams(roleParamSchema),
  resetRoleController,
);
// Per-user permission override — stub until the data layer supports it.
permissionRoutes.put(
  '/:userId',
  auth,
  tenant,
  adminOnly,
  currentAdministrator,
  validateParams(userIdParamSchema),
  validateBody(updateRoleSchema),
  setUserPermissionsController,
);
