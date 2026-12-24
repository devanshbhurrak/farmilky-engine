import { describe, expect, it } from 'vitest';
import { ALL_PERMISSIONS, DEFAULT_ROLE_PERMISSIONS, PERMISSIONS } from '../../shared/constants/permissions.js';
import { DELIVERY_CAPABILITIES } from '../../modules/deliveries/delivery.authorization.js';

describe('delivery capability separation', () => {
  it('registers fulfillment separately from manifest writes and read access', () => {
    expect(DELIVERY_CAPABILITIES.fulfill).toBe(PERMISSIONS.DELIVERY_FULFILL);
    expect(DELIVERY_CAPABILITIES.fulfill).not.toBe(PERMISSIONS.MANIFEST_UPDATE);
    expect(DELIVERY_CAPABILITIES.fulfill).not.toBe(PERMISSIONS.DELIVERY_BOARD_VIEW);
    expect(ALL_PERMISSIONS).toContain(PERMISSIONS.DELIVERY_FULFILL);
  });

  it.each(['agent', 'delivery', 'delivery_partner'])('preserves ordinary fulfillment for new %s roles without sensitive grants', (role) => {
    const grants = DEFAULT_ROLE_PERMISSIONS[role];
    expect(grants).toContain(PERMISSIONS.DELIVERY_FULFILL);
    expect(grants).toContain(PERMISSIONS.MANIFEST_UPDATE);
    expect(grants).not.toContain(PERMISSIONS.DELIVERY_INSTANT);
    expect(grants).not.toContain(PERMISSIONS.DELIVERY_CORRECT);
    expect(grants).not.toContain(PERMISSIONS.DELIVERY_RESCHEDULE);
    expect(grants).not.toContain(PERMISSIONS.DELIVERY_CANCEL);
    expect(grants).not.toContain(PERMISSIONS.DELIVERY_CONFIRM);
  });
});
