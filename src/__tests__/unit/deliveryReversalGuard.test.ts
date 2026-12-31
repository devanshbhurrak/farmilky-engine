import { describe, expect, it } from 'vitest';
import { shouldReverseExistingDelivery } from '../../modules/deliveries/delivery.service.js';

describe('delivery.service.shouldReverseExistingDelivery', () => {
  it('returns true for every previously chargeable status (even when transitioning to failed/skipped/missed)', () => {
    expect(shouldReverseExistingDelivery({ status: 'delivered' })).toBe(true);
    expect(shouldReverseExistingDelivery({ status: 'partial' })).toBe(true);
    expect(shouldReverseExistingDelivery({ status: 'extra' })).toBe(true);
  });

  it('returns false for previously non-chargeable statuses', () => {
    expect(shouldReverseExistingDelivery({ status: 'pending' })).toBe(false);
    expect(shouldReverseExistingDelivery({ status: 'failed' })).toBe(false);
    expect(shouldReverseExistingDelivery({ status: 'skipped' })).toBe(false);
    expect(shouldReverseExistingDelivery({ status: 'missed' })).toBe(false);
  });

  it('returns false when no existing delivery record exists', () => {
    expect(shouldReverseExistingDelivery(null)).toBe(false);
    expect(shouldReverseExistingDelivery(undefined)).toBe(false);
  });
});
