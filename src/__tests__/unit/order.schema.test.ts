import { describe, expect, it } from 'vitest';
import { instantDeliverySchema, orderItemInputSchema } from '../../modules/orders/order.schema.js';

const uuid = '11111111-1111-4111-8111-111111111111';

describe('order item validation', () => {
  it('accepts an optional variant and custom price override', () => {
    const result = orderItemInputSchema.safeParse({
      productId: uuid,
      variantId: uuid,
      quantity: 2,
      price: 37.5,
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.price).toBe(37.5);
      expect(result.data.variantId).toBe(uuid);
    }
  });

  it('rejects a negative price override', () => {
    const result = orderItemInputSchema.safeParse({
      productId: uuid,
      quantity: 1,
      price: -1,
    });

    expect(result.success).toBe(false);
  });

  it('allows instant deliveries with a zero price for complimentary items', () => {
    const result = instantDeliverySchema.safeParse({
      userId: uuid,
      items: [{ productId: uuid, quantity: 1, price: 0 }],
    });

    expect(result.success).toBe(true);
  });
});
