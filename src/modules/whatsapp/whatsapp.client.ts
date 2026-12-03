import { createHmac, timingSafeEqual } from 'node:crypto';
import { env } from '../../shared/config/env.js';

export interface SendTemplateResult {
  ok: boolean;
  metaMessageId?: string;
  errorCode?: string;
  errorMessage?: string;
}

/**
 * Validates and normalizes a phone number to E.164 digits without leading '+'.
 * - Accepts 10-digit Indian mobile numbers (starting with 6-9) -> prepends '91'.
 * - Accepts valid international numbers (10-15 digits, not starting with 0).
 * - Returns null for invalid numbers instead of blindly prepending a country code.
 */
export function normalizeWhatsAppPhone(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/[\s\-().]/g, '').replace(/^\+/, '');
  if (!/^\d+$/.test(cleaned)) return null;

  if (/^[6-9]\d{9}$/.test(cleaned)) {
    return `91${cleaned}`;
  }
  if (/^[1-9]\d{9,14}$/.test(cleaned)) {
    return cleaned;
  }
  return null;
}

export function isWhatsAppConfigured(): boolean {
  return Boolean(
    env.whatsappEnabled &&
      env.whatsappAccessToken &&
      env.whatsappPhoneNumberId,
  );
}

/**
 * Sends an approved WhatsApp template message via the official Meta Cloud API.
 */
export async function sendWhatsAppTemplateMessage(params: {
  to: string;
  templateName: string;
  languageCode?: string;
  bodyParams: string[];
}): Promise<SendTemplateResult> {
  const token = env.whatsappAccessToken;
  const phoneNumberId = env.whatsappPhoneNumberId;
  const apiVersion = env.whatsappApiVersion;

  if (!token || !phoneNumberId) {
    return {
      ok: false,
      errorCode: 'NOT_CONFIGURED',
      errorMessage: 'WhatsApp Cloud API credentials are not configured',
    };
  }

  const url = `https://graph.facebook.com/${apiVersion}/${phoneNumberId}/messages`;

  const components =
    params.bodyParams.length > 0
      ? [
          {
            type: 'body',
            parameters: params.bodyParams.map((text) => ({
              type: 'text',
              text: String(text ?? ''),
            })),
          },
        ]
      : [];

  const body = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: params.to,
    type: 'template',
    template: {
      name: params.templateName,
      language: { code: params.languageCode ?? 'en' },
      ...(components.length > 0 ? { components } : {}),
    },
  };

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });

    const data = (await res.json().catch(() => ({}))) as {
      messages?: Array<{ id?: string }>;
      error?: { code?: number | string; message?: string };
    };

    if (!res.ok) {
      return {
        ok: false,
        errorCode: data.error?.code ? String(data.error.code) : `HTTP_${res.status}`,
        errorMessage: data.error?.message ?? `Meta API returned status ${res.status}`,
      };
    }

    const metaMessageId = data.messages?.[0]?.id;
    return { ok: true, metaMessageId };
  } catch (err) {
    return {
      ok: false,
      errorCode: 'NETWORK_ERROR',
      errorMessage: err instanceof Error ? err.message : 'Unknown network error',
    };
  }
}

/**
 * Sends a custom free-form text message via the official Meta Cloud API.
 * Note: Meta only delivers free-form text within an active 24-hour customer service window.
 */
export async function sendWhatsAppTextMessage(params: {
  to: string;
  text: string;
}): Promise<SendTemplateResult> {
  const token = env.whatsappAccessToken;
  const phoneNumberId = env.whatsappPhoneNumberId;
  const apiVersion = env.whatsappApiVersion;

  if (!token || !phoneNumberId) {
    return {
      ok: false,
      errorCode: 'NOT_CONFIGURED',
      errorMessage: 'WhatsApp Cloud API credentials are not configured',
    };
  }

  const url = `https://graph.facebook.com/${apiVersion}/${phoneNumberId}/messages`;

  const body = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: params.to,
    type: 'text',
    text: { body: params.text },
  };

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });

    const data = (await res.json().catch(() => ({}))) as {
      messages?: Array<{ id?: string }>;
      error?: { code?: number | string; message?: string };
    };

    if (!res.ok) {
      return {
        ok: false,
        errorCode: data.error?.code ? String(data.error.code) : `HTTP_${res.status}`,
        errorMessage: data.error?.message ?? `Meta API returned status ${res.status}`,
      };
    }

    return { ok: true, metaMessageId: data.messages?.[0]?.id };
  } catch (err) {
    return {
      ok: false,
      errorCode: 'NETWORK_ERROR',
      errorMessage: err instanceof Error ? err.message : 'Unknown network error',
    };
  }
}

/**
 * Verifies Meta webhook X-Hub-Signature-256 header using WHATSAPP_APP_SECRET.
 */
export function verifyMetaWebhookSignature(
  rawBody: string,
  signatureHeader: string | undefined,
): boolean {
  const appSecret = env.whatsappAppSecret;
  if (!appSecret || !signatureHeader) return false;

  const expected = `sha256=${createHmac('sha256', appSecret).update(rawBody).digest('hex')}`;
  const a = Buffer.from(signatureHeader);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
