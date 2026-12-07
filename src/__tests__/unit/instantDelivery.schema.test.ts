import { describe, it, expect } from 'vitest';
import { recordInstantDeliverySchema } from '../../modules/deliveries/delivery.schema.js';

const validUuid = '11111111-1111-4111-8111-111111111111';
const validItem = {
  productId: validUuid,
  productName: 'Fresh Cow Milk',
  quantity: 2,
  unitPrice: 60,
};

describe('recordInstantDeliverySchema', () => {
  it('accepts an existing customerId with valid items', () => {
    const res = recordInstantDeliverySchema.safeParse({
      customerId: validUuid,
      deliveryDate: '2026-12-07',
      items: [validItem],
    });
    expect(res.success).toBe(true);
  });

  it('accepts a minimal newCustomer with only name', () => {
    const res = recordInstantDeliverySchema.safeParse({
      newCustomer: { name: 'Walk-in Customer', phone: '', assignedAreaId: '' },
      deliveryDate: '2026-12-07',
      items: [validItem],
    });
    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.data.newCustomer?.phone).toBeUndefined();
      expect(res.data.newCustomer?.assignedAreaId).toBeUndefined();
    }
  });

  it('rejects invalid 10-digit phone on newCustomer', () => {
    const res = recordInstantDeliverySchema.safeParse({
      newCustomer: { name: 'Test', phone: '12345' },
      deliveryDate: '2026-12-07',
      items: [validItem],
    });
    expect(res.success).toBe(false);
  });

  it('rejects when neither customerId nor newCustomer is provided', () => {
    const res = recordInstantDeliverySchema.safeParse({
      deliveryDate: '2026-12-07',
      items: [validItem],
    });
    expect(res.success).toBe(false);
  });

  it('rejects when both customerId and newCustomer are provided', () => {
    const res = recordInstantDeliverySchema.safeParse({
      customerId: validUuid,
      newCustomer: { name: 'Test' },
      deliveryDate: '2026-12-07',
      items: [validItem],
    });
    expect(res.success).toBe(false);
  });

  it('rejects empty items array', () => {
    const res = recordInstantDeliverySchema.safeParse({
      customerId: validUuid,
      deliveryDate: '2026-12-07',
      items: [],
    });
    expect(res.success).toBe(false);
  });
});
