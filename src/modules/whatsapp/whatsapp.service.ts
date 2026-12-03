import { env } from '../../shared/config/env.js';
import { getJobQueue } from '../../shared/jobs/index.js';
import { logger } from '../../shared/utils/logger.js';
import {
  isWhatsAppConfigured,
  normalizeWhatsAppPhone,
  sendWhatsAppTemplateMessage,
  sendWhatsAppTextMessage,
} from './whatsapp.client.js';
import {
  createNotificationLog,
  findById,
  findByIdempotencyKey,
  getTenantSettings,
  isCustomerWhatsAppOptedIn,
  updateNotificationStatus,
  updateStatusByMetaMessageId,
} from './whatsapp.repository.js';
import {
  DEFAULT_WHATSAPP_TEMPLATES,
  type EnqueueWhatsAppParams,
  type WhatsAppEventType,
  type WhatsAppJobPayload,
} from './whatsapp.types.js';

/**
 * Enqueues a WhatsApp notification job reliably after a business transaction.
 * Never throws: queue or validation failures are logged so core flows are unaffected.
 */
export async function enqueueWhatsAppNotification(
  params: EnqueueWhatsAppParams,
): Promise<{ queued: boolean; notificationId?: string; reason?: string }> {
  try {
    const normalizedPhone = normalizeWhatsAppPhone(params.recipientPhone);
    if (!normalizedPhone) {
      logger.warn(
        { eventType: params.eventType, tenantId: params.tenantId },
        'whatsapp: invalid phone number, skipping notification',
      );
      return { queued: false, reason: 'invalid_phone' };
    }

    const existing = await findByIdempotencyKey(params.idempotencyKey);
    if (existing) {
      return { queued: false, notificationId: existing.id, reason: 'duplicate' };
    }

    const settings = await getTenantSettings(params.tenantId);
    const masterEnabled = settings.whatsappNotificationsEnabled ?? true;
    const eventEnabled = settings.whatsappEvents?.[params.eventType] ?? true;

    const templateName =
      params.templateNameOverride ||
      settings.whatsappTemplates?.[params.eventType] ||
      DEFAULT_WHATSAPP_TEMPLATES[params.eventType];

    if (!masterEnabled || !eventEnabled) {
      const skipped = await createNotificationLog({
        tenantId: params.tenantId,
        recipientPhone: normalizedPhone,
        recipientName: params.recipientName ?? null,
        recipientType: params.recipientType ?? 'customer',
        recipientId: params.recipientId ?? null,
        eventType: params.eventType,
        templateName,
        templateParams: params.templateParams,
        idempotencyKey: params.idempotencyKey,
        status: 'skipped',
        errorMessage: 'Disabled in tenant WhatsApp settings',
      });
      return { queued: false, notificationId: skipped.id, reason: 'disabled_by_tenant' };
    }

    if ((params.recipientType ?? 'customer') === 'customer' && params.recipientId) {
      const optedIn = await isCustomerWhatsAppOptedIn(params.recipientId);
      if (!optedIn) {
        const skipped = await createNotificationLog({
          tenantId: params.tenantId,
          recipientPhone: normalizedPhone,
          recipientName: params.recipientName ?? null,
          recipientType: 'customer',
          recipientId: params.recipientId,
          eventType: params.eventType,
          templateName,
          templateParams: params.templateParams,
          idempotencyKey: params.idempotencyKey,
          status: 'skipped',
          errorCode: 'NO_CONSENT',
          errorMessage: 'Customer has not opted in to WhatsApp notifications',
        });
        return { queued: false, notificationId: skipped.id, reason: 'no_consent' };
      }
    }

    const record = await createNotificationLog({
      tenantId: params.tenantId,
      recipientPhone: normalizedPhone,
      recipientName: params.recipientName ?? null,
      recipientType: params.recipientType ?? 'customer',
      recipientId: params.recipientId ?? null,
      eventType: params.eventType,
      templateName,
      templateParams: params.templateParams,
      idempotencyKey: params.idempotencyKey,
      status: 'queued',
    });

    const jobPayload: WhatsAppJobPayload = {
      notificationId: record.id,
      tenantId: params.tenantId,
      ...(params.languageCode ? { languageCode: params.languageCode } : {}),
    };

    await getJobQueue().enqueue('whatsapp-notification', jobPayload, {
      maxAttempts: 3,
    });

    return { queued: true, notificationId: record.id };
  } catch (err) {
    logger.error(
      { err, eventType: params.eventType, tenantId: params.tenantId },
      'whatsapp: failed to enqueue notification',
    );
    return { queued: false, reason: 'enqueue_error' };
  }
}

/**
 * Processes a queued WhatsApp notification job by calling the Meta Cloud API.
 */
export async function processWhatsAppNotification(
  payload: WhatsAppJobPayload,
): Promise<void> {
  const record = await findById(payload.notificationId);
  if (!record) {
    logger.warn({ notificationId: payload.notificationId }, 'whatsapp: notification record not found');
    return;
  }

  if (record.status !== 'queued') {
    return;
  }

  if (!isWhatsAppConfigured()) {
    await updateNotificationStatus(record.id, {
      status: 'skipped',
      errorCode: 'NOT_CONFIGURED',
      errorMessage: 'WHATSAPP_ENABLED is false or Meta credentials are missing',
    });
    return;
  }

  const resolvedLanguageCode =
    payload.languageCode ??
    (record.templateName === 'hello_world' || record.templateName.startsWith('jaspers_market_')
      ? 'en_US'
      : 'en');

  const result = await sendWhatsAppTemplateMessage({
    to: record.recipientPhone,
    templateName: record.templateName,
    languageCode: resolvedLanguageCode,
    bodyParams: record.templateParams,
  });

  if (result.ok) {
    await updateNotificationStatus(record.id, {
      status: 'sent',
      metaMessageId: result.metaMessageId ?? null,
      sentAt: new Date(),
    });
  } else {
    await updateNotificationStatus(record.id, {
      status: 'failed',
      errorCode: result.errorCode ?? 'API_ERROR',
      errorMessage: result.errorMessage ?? 'Failed to send WhatsApp message',
      failedAt: new Date(),
    });
    // Throw for transient network, rate-limit (429), or 5xx errors so the job queue can retry
    if (
      result.errorCode === 'NETWORK_ERROR' ||
      result.errorCode === 'HTTP_429' ||
      result.errorCode?.startsWith('HTTP_5')
    ) {
      throw new Error(`WhatsApp transient failure: ${result.errorMessage}`);
    }
  }
}

interface MetaWebhookBody {
  entry?: Array<{
    changes?: Array<{
      value?: {
        statuses?: Array<{
          id?: string;
          status?: string;
          timestamp?: string;
          errors?: Array<{ code?: number; title?: string; message?: string }>;
        }>;
      };
    }>;
  }>;
}

/**
 * Processes Meta WhatsApp Cloud API webhook status callbacks.
 */
export async function handleMetaWebhookPayload(body: MetaWebhookBody): Promise<number> {
  let updatedCount = 0;

  for (const entry of body.entry ?? []) {
    for (const change of entry.changes ?? []) {
      for (const st of change.value?.statuses ?? []) {
        if (!st.id || !st.status) continue;
        if (!['sent', 'delivered', 'read', 'failed'].includes(st.status)) continue;

        const ts = st.timestamp ? new Date(Number(st.timestamp) * 1000) : new Date();
        const err = st.errors?.[0];
        const matched = await updateStatusByMetaMessageId(
          st.id,
          st.status as 'sent' | 'delivered' | 'read' | 'failed',
          ts,
          err
            ? {
                code: err.code ? String(err.code) : undefined,
                message: err.message ?? err.title,
              }
            : undefined,
        );
        if (matched) updatedCount += 1;
      }
    }
  }

  return updatedCount;
}

export function getGlobalWhatsAppStatus() {
  return {
    enabled: env.whatsappEnabled,
    configured: isWhatsAppConfigured(),
    apiVersion: env.whatsappApiVersion,
    hasPhoneNumberId: Boolean(env.whatsappPhoneNumberId),
    hasAccessToken: Boolean(env.whatsappAccessToken),
    hasAppSecret: Boolean(env.whatsappAppSecret),
    hasWebhookVerifyToken: Boolean(env.whatsappWebhookVerifyToken),
  };
}

export function resolveEventDefaultTemplate(eventType: WhatsAppEventType): string {
  return DEFAULT_WHATSAPP_TEMPLATES[eventType];
}

/**
 * Sends a custom instant text message immediately and logs it to notification history.
 */
export async function sendCustomWhatsAppMessage(params: {
  tenantId: string;
  recipientPhone: string;
  recipientName?: string;
  message: string;
}) {
  const normalizedPhone = normalizeWhatsAppPhone(params.recipientPhone);
  if (!normalizedPhone) {
    return { ok: false, reason: 'invalid_phone', errorMessage: 'Invalid phone number' };
  }

  const record = await createNotificationLog({
    tenantId: params.tenantId,
    recipientPhone: normalizedPhone,
    recipientName: params.recipientName?.trim() || null,
    recipientType: 'other',
    eventType: 'custom_message',
    templateName: 'custom_text',
    templateParams: [params.message],
    idempotencyKey: `custom:${params.tenantId}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`,
    status: 'queued',
  });

  if (!isWhatsAppConfigured()) {
    await updateNotificationStatus(record.id, {
      status: 'skipped',
      errorCode: 'NOT_CONFIGURED',
      errorMessage: 'WHATSAPP_ENABLED is false or Meta credentials are missing',
    });
    return {
      ok: false,
      notificationId: record.id,
      status: 'skipped',
      errorMessage: 'WhatsApp Cloud API is not configured or disabled',
    };
  }

  const result = await sendWhatsAppTextMessage({
    to: normalizedPhone,
    text: params.message,
  });

  if (result.ok) {
    await updateNotificationStatus(record.id, {
      status: 'sent',
      metaMessageId: result.metaMessageId ?? null,
      sentAt: new Date(),
    });
    return {
      ok: true,
      notificationId: record.id,
      status: 'sent',
      metaMessageId: result.metaMessageId,
    };
  }

  await updateNotificationStatus(record.id, {
    status: 'failed',
    errorCode: result.errorCode ?? 'API_ERROR',
    errorMessage: result.errorMessage ?? 'Failed to send WhatsApp message',
    failedAt: new Date(),
  });

  return {
    ok: false,
    notificationId: record.id,
    status: 'failed',
    errorCode: result.errorCode,
    errorMessage: result.errorMessage,
  };
}
