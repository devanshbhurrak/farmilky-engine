export const WHATSAPP_EVENTS = [
  'customer_welcome',
  'supplier_welcome',
  'payment_received',
  'payment_reminder',
  'monthly_invoice_generated',
  'subscription_activated',
  'subscription_paused',
  'subscription_resumed',
] as const;

export type WhatsAppEventType = (typeof WHATSAPP_EVENTS)[number];

export type WhatsAppNotificationStatus =
  | 'queued'
  | 'sent'
  | 'delivered'
  | 'read'
  | 'failed'
  | 'skipped';

export const DEFAULT_WHATSAPP_TEMPLATES: Record<WhatsAppEventType, string> = {
  customer_welcome: 'farmilky_customer_welcome',
  supplier_welcome: 'farmilky_supplier_welcome',
  payment_received: 'farmilky_payment_received',
  payment_reminder: 'farmilky_payment_reminder',
  monthly_invoice_generated: 'farmilky_monthly_invoice',
  subscription_activated: 'farmilky_subscription_activated',
  subscription_paused: 'farmilky_subscription_paused',
  subscription_resumed: 'farmilky_subscription_resumed',
};

export interface EnqueueWhatsAppParams {
  tenantId: string;
  recipientPhone: string;
  recipientName?: string | null;
  recipientType?: 'customer' | 'supplier' | 'other';
  recipientId?: string | null;
  eventType: WhatsAppEventType;
  templateParams: string[];
  idempotencyKey: string;
  templateNameOverride?: string;
  languageCode?: string;
}

export interface WhatsAppJobPayload {
  notificationId: string;
  tenantId: string;
  languageCode?: string;
}
