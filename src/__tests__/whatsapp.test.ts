import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configureEnv, resetEnv } from '../shared/config/env.js';
import {
  normalizeWhatsAppPhone,
  sendWhatsAppTemplateMessage,
  verifyMetaWebhookSignature,
} from '../modules/whatsapp/whatsapp.client.js';

describe('WhatsApp Client', () => {
  beforeEach(() => {
    configureEnv({
      WHATSAPP_ENABLED: 'true',
      WHATSAPP_ACCESS_TOKEN: 'test-token',
      WHATSAPP_PHONE_NUMBER_ID: '123456789',
      WHATSAPP_APP_SECRET: 'test-app-secret',
      WHATSAPP_API_VERSION: 'v22.0',
    });
  });

  afterEach(() => {
    resetEnv();
    vi.restoreAllMocks();
  });

  it('normalizes valid 10-digit Indian mobile numbers', () => {
    expect(normalizeWhatsAppPhone('9876543210')).toBe('919876543210');
    expect(normalizeWhatsAppPhone('+91 98765-43210')).toBe('919876543210');
  });

  it('accepts valid international numbers without blindly prepending 91', () => {
    expect(normalizeWhatsAppPhone('+14155552671')).toBe('14155552671');
    expect(normalizeWhatsAppPhone('447911123456')).toBe('447911123456');
  });

  it('rejects invalid phone numbers', () => {
    expect(normalizeWhatsAppPhone('')).toBeNull();
    expect(normalizeWhatsAppPhone('12345')).toBeNull();
    expect(normalizeWhatsAppPhone('0123456789')).toBeNull();
    expect(normalizeWhatsAppPhone('abc1234567')).toBeNull();
  });

  it('verifies Meta webhook X-Hub-Signature-256', () => {
    const body = JSON.stringify({ entry: [] });
    const sig = `sha256=${createHmac('sha256', 'test-app-secret').update(body).digest('hex')}`;
    expect(verifyMetaWebhookSignature(body, sig)).toBe(true);
    expect(verifyMetaWebhookSignature(body, 'sha256=invalid')).toBe(false);
    expect(verifyMetaWebhookSignature(body, undefined)).toBe(false);
  });

  it('sends template message via Meta Graph API', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ messages: [{ id: 'wamid.test123' }] }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await sendWhatsAppTemplateMessage({
      to: '919876543210',
      templateName: 'farmilky_customer_welcome',
      bodyParams: ['Asha', 'Farmilky'],
    });

    expect(res.ok).toBe(true);
    expect(res.metaMessageId).toBe('wamid.test123');
    expect(fetchMock).toHaveBeenCalledWith(
      'https://graph.facebook.com/v22.0/123456789/messages',
      expect.objectContaining({ method: 'POST' }),
    );
  });
});
