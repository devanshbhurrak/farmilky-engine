import { processWhatsAppNotification } from '../../../modules/whatsapp/whatsapp.service.js';
import type { WhatsAppJobPayload } from '../../../modules/whatsapp/whatsapp.types.js';

export async function whatsappNotificationProcessor(
  payload: Record<string, unknown>,
): Promise<void> {
  const notificationId =
    typeof payload['notificationId'] === 'string' ? payload['notificationId'] : '';
  const tenantId = typeof payload['tenantId'] === 'string' ? payload['tenantId'] : '';
  if (!notificationId || !tenantId) return;

  const languageCode =
    typeof payload['languageCode'] === 'string' ? payload['languageCode'] : undefined;

  const jobPayload: WhatsAppJobPayload = { notificationId, tenantId, languageCode };
  await processWhatsAppNotification(jobPayload);
}
