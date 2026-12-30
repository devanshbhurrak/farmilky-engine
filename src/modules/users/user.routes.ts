import { financialAdministrator } from '../payments/payment.authorization.js';
import { Hono } from 'hono';
import type { HonoEnv } from '../../shared/types/index.js';
import { adminOnly } from '../../shared/middleware/adminOnly.js';
import { auth } from '../../shared/middleware/auth.js';
import { idempotency } from '../../shared/middleware/idempotency.js';
import { tenant } from '../../shared/middleware/tenant.js';
import { validateBody, validateParams, validateQuery } from '../../shared/middleware/validate.js';
import {
  createAdminUser,
  createUserAdjustment,
  deleteAdminUser,
  getAdminUser,
  getBalanceSummary,
  getProfile,
  listAdminUsers,
  login,
  logout,
  refresh,
  register,
  updateAdminUser,
  updateDeliveryConfig,
  updateProfile,
} from './user.controller.js';
import {
  adminBalanceSummaryQuerySchema,
  adminCreateUserSchema,
  adminListQuerySchema,
  adminUpdateUserSchema,
  customerRegisterSchema,
  deliveryConfigSchema,
  loginSchema,
  refreshBodySchema,
  updateProfileSchema,
  userAdjustmentSchema,
  userIdParamSchema,
} from './user.schema.js';

export const userRoutes = new Hono<HonoEnv>();

userRoutes.post('/register', validateBody(customerRegisterSchema), register);
userRoutes.post('/login', validateBody(loginSchema), login);
userRoutes.post('/logout', auth, logout);
userRoutes.post('/refresh', validateBody(refreshBodySchema), refresh);

userRoutes.get('/profile', auth, tenant, getProfile);
userRoutes.put('/profile', auth, tenant, validateBody(updateProfileSchema), updateProfile);

userRoutes.get('/admin/all', auth, tenant, adminOnly, validateQuery(adminListQuerySchema), listAdminUsers);
userRoutes.post(
  '/admin/create',
  auth,
  tenant,
  adminOnly,
  validateBody(adminCreateUserSchema),
  createAdminUser,
);
// Registered before '/admin/:id' so the static path is not parsed as a UUID.
userRoutes.get(
  '/admin/balance-summary',
  auth,
  tenant,
  adminOnly,
  validateQuery(adminBalanceSummaryQuerySchema),
  getBalanceSummary,
);
userRoutes.get('/admin/:id', auth, tenant, adminOnly, validateParams(userIdParamSchema), getAdminUser);
userRoutes.put(
  '/admin/:id',
  auth,
  tenant,
  adminOnly,
  validateParams(userIdParamSchema),
  validateBody(adminUpdateUserSchema),
  updateAdminUser,
);
userRoutes.delete(
  '/admin/:id',
  auth,
  tenant,
  adminOnly,
  validateParams(userIdParamSchema),
  deleteAdminUser,
);
userRoutes.put(
  '/admin/:id/delivery-config',
  auth,
  tenant,
  adminOnly,
  validateParams(userIdParamSchema),
  validateBody(deliveryConfigSchema),
  updateDeliveryConfig,
);
userRoutes.post(
  '/admin/:id/adjustments',
  auth,
  tenant,
  financialAdministrator,
  idempotency,
  validateParams(userIdParamSchema),
  validateBody(userAdjustmentSchema),
  createUserAdjustment,
);
