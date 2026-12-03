import { Hono } from 'hono';
import { adminOnly } from '../../shared/middleware/adminOnly.js';
import { auth } from '../../shared/middleware/auth.js';
import { tenant } from '../../shared/middleware/tenant.js';
import type { HonoEnv } from '../../shared/types/index.js';
import {
  getWhatsAppSettingsController,
  listWhatsAppHistoryController,
  receiveWebhookController,
  sendCustomWhatsAppController,
  sendTestWhatsAppController,
  updateWhatsAppSettingsController,
  verifyWebhookController,
} from './whatsapp.controller.js';

export const whatsappRoutes = new Hono<HonoEnv>();

// Public Meta webhook endpoints (verified via verify_token / X-Hub-Signature-256)
whatsappRoutes.get('/webhook', verifyWebhookController);
whatsappRoutes.post('/webhook', receiveWebhookController);

// Admin-only management endpoints
whatsappRoutes.use('/settings', auth, tenant, adminOnly);
whatsappRoutes.get('/settings', getWhatsAppSettingsController);
whatsappRoutes.patch('/settings', updateWhatsAppSettingsController);

whatsappRoutes.use('/history', auth, tenant, adminOnly);
whatsappRoutes.get('/history', listWhatsAppHistoryController);

whatsappRoutes.use('/test', auth, tenant, adminOnly);
whatsappRoutes.post('/test', sendTestWhatsAppController);

whatsappRoutes.use('/send-custom', auth, tenant, adminOnly);
whatsappRoutes.post('/send-custom', sendCustomWhatsAppController);
