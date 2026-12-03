import type { Context } from 'hono';
import { env } from '../../shared/config/env.js';
import type { AuthUser, HonoEnv } from '../../shared/types/index.js';
import { logger } from '../../shared/utils/logger.js';
import { verifyMetaWebhookSignature } from './whatsapp.client.js';
import {
  getTenantSettings,
  listNotifications,
  updateTenantWhatsappSettings,
} from './whatsapp.repository.js';
import {
  enqueueWhatsAppNotification,
  getGlobalWhatsAppStatus,
  handleMetaWebhookPayload,
  sendCustomWhatsAppMessage,
} from './whatsapp.service.js';
import { DEFAULT_WHATSAPP_TEMPLATES, WHATSAPP_EVENTS, type WhatsAppEventType } from './whatsapp.types.js';

export async function verifyWebhookController(c: Context<HonoEnv>) {
  const mode = c.req.query('hub.mode');
  const token = c.req.query('hub.verify_token');
  const challenge = c.req.query('hub.challenge');

  if (
    mode === 'subscribe' &&
    env.whatsappWebhookVerifyToken &&
    token === env.whatsappWebhookVerifyToken &&
    challenge
  ) {
    return c.text(challenge, 200);
  }

  return c.json({ error: 'Webhook verification failed' }, 403);
}

export async function receiveWebhookController(c: Context<HonoEnv>) {
  const rawBody = await c.req.text();
  const signature = c.req.header('x-hub-signature-256');

  if (env.whatsappAppSecret && !verifyMetaWebhookSignature(rawBody, signature)) {
    logger.warn('whatsapp: invalid webhook signature');
    return c.json({ error: 'Invalid signature' }, 401);
  }

  try {
    const parsed = JSON.parse(rawBody);
    const updated = await handleMetaWebhookPayload(parsed);
    return c.json({ ok: true, updated }, 200);
  } catch (err) {
    logger.error({ err }, 'whatsapp: failed to process webhook');
    return c.json({ error: 'Invalid webhook payload' }, 400);
  }
}

export async function getWhatsAppSettingsController(c: Context<HonoEnv>) {
  const tenantId = (c.get('user') as AuthUser).tenantId;
  const settings = await getTenantSettings(tenantId);

  const events = Object.fromEntries(
    WHATSAPP_EVENTS.map((ev) => [ev, settings.whatsappEvents?.[ev] ?? true]),
  );
  const templates = Object.fromEntries(
    WHATSAPP_EVENTS.map((ev) => [
      ev,
      settings.whatsappTemplates?.[ev] ?? DEFAULT_WHATSAPP_TEMPLATES[ev],
    ]),
  );

  return c.json({
    status: getGlobalWhatsAppStatus(),
    settings: {
      whatsappNotificationsEnabled: settings.whatsappNotificationsEnabled ?? true,
      whatsappEvents: events,
      whatsappTemplates: templates,
    },
    defaultTemplates: DEFAULT_WHATSAPP_TEMPLATES,
  });
}

export async function updateWhatsAppSettingsController(c: Context<HonoEnv>) {
  const tenantId = (c.get('user') as AuthUser).tenantId;
  const body = await c.req.json<{
    whatsappNotificationsEnabled?: boolean;
    whatsappEvents?: Record<string, boolean>;
    whatsappTemplates?: Record<string, string>;
  }>();

  const updated = await updateTenantWhatsappSettings(tenantId, body);
  return c.json({ ok: true, settings: updated });
}

export async function listWhatsAppHistoryController(c: Context<HonoEnv>) {
  const tenantId = (c.get('user') as AuthUser).tenantId;
  const page = Number(c.req.query('page') ?? 1);
  const limit = Number(c.req.query('limit') ?? 20);
  const status = c.req.query('status') || undefined;
  const eventType = c.req.query('eventType') || undefined;
  const search = c.req.query('search') || undefined;

  const result = await listNotifications(tenantId, {
    page,
    limit,
    status,
    eventType,
    search,
  });

  return c.json(result);
}

export async function sendTestWhatsAppController(c: Context<HonoEnv>) {
  const tenantId = (c.get('user') as AuthUser).tenantId;
  const body = await c.req.json<{
    phone?: string;
    eventType?: WhatsAppEventType;
    templateName?: string;
    languageCode?: string;
    params?: string[];
  }>();

  const targetPhone = body.phone?.trim() || env.whatsappTestRecipient;
  if (!targetPhone) {
    return c.json(
      {
        queued: false,
        reason: 'missing_test_recipient',
        errorMessage: 'Provide a phone number or set WHATSAPP_TEST_RECIPIENT in .env',
      },
      400,
    );
  }

  const eventType: WhatsAppEventType =
    body.eventType && WHATSAPP_EVENTS.includes(body.eventType)
      ? body.eventType
      : 'customer_welcome';

  const result = await enqueueWhatsAppNotification({
    tenantId,
    recipientPhone: targetPhone,
    recipientName: 'Test Recipient',
    recipientType: 'other',
    eventType,
    templateNameOverride: body.templateName,
    languageCode: body.languageCode,
    templateParams: body.params ?? (body.templateName === 'hello_world' ? [] : ['Test Customer', 'Farmilky']),
    idempotencyKey: `test:${tenantId}:${Date.now()}`,
  });

  return c.json(result, result.queued ? 202 : 200);
}

export async function sendCustomWhatsAppController(c: Context<HonoEnv>) {
  const tenantId = (c.get('user') as AuthUser).tenantId;
  const body = await c.req.json<{
    phone: string;
    recipientName?: string;
    message: string;
  }>();

  if (!body.phone?.trim() || !body.message?.trim()) {
    return c.json({ ok: false, errorMessage: 'Phone and message are required' }, 400);
  }

  const result = await sendCustomWhatsAppMessage({
    tenantId,
    recipientPhone: body.phone,
    recipientName: body.recipientName,
    message: body.message.trim(),
  });

  return c.json(result, result.ok ? 200 : 400);
}
