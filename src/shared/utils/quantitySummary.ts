/**
 * Unit-safe quantity normalization and aggregation helpers.
 *
 * Quantities are scaled by 1000 (matching numeric(10,3) columns) and money by
 * 100 (matching numeric(12,2) columns) so sums avoid IEEE-754 floating-point
 * drift. Incompatible units (e.g. L vs g vs kg vs ml vs unit) are NEVER
 * combined into a single total.
 */

const UNIT_ALIASES: Record<string, string> = {
  l: 'L',
  liter: 'L',
  litre: 'L',
  liters: 'L',
  litres: 'L',
  ml: 'ml',
  milliliter: 'ml',
  millilitre: 'ml',
  milliliters: 'ml',
  millilitres: 'ml',
  kg: 'kg',
  kilogram: 'kg',
  kilograms: 'kg',
  g: 'g',
  gm: 'g',
  gms: 'g',
  gram: 'g',
  grams: 'g',
  unit: 'unit',
  units: 'unit',
  pc: 'unit',
  pcs: 'unit',
  packet: 'unit',
  packets: 'unit',
};

const UNIT_ORDER: Record<string, number> = {
  L: 0,
  ml: 1,
  kg: 2,
  g: 3,
  unit: 4,
};

export function normalizeUnit(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return UNIT_ALIASES[trimmed.toLowerCase()] ?? trimmed;
}

export function roundQty(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round((value + Number.EPSILON) * 1000) / 1000;
}

export function roundMoney(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export interface SummarizableItem {
  productId?: string | null;
  productName?: string | null;
  variantLabel?: string | null;
  description?: string | null;
  quantity: number | string | null | undefined;
  unit?: string | null;
  rate?: number | string | null;
  amount?: number | string | null;
}

export interface NormalizedTxnItem {
  description: string;
  productId: string | null;
  productName: string | null;
  variantLabel: string | null;
  quantity: number | null;
  unit: string | null;
  rate: number | null;
  amount: number;
}

export interface UnitQuantityTotal {
  unit: string | null;
  quantity: number;
}

export interface ProductQuantityTotal {
  productId: string | null;
  productName: string;
  variantLabel: string | null;
  unit: string | null;
  quantity: number;
  amount: number;
}

export function normalizeTxnItem(raw: SummarizableItem): NormalizedTxnItem {
  const qtyNum = raw.quantity === null || raw.quantity === undefined || raw.quantity === '' ? null : Number(raw.quantity);
  const rateNum = raw.rate === null || raw.rate === undefined || raw.rate === '' ? null : Number(raw.rate);
  const amountNum = Number(raw.amount ?? 0);
  const productName = typeof raw.productName === 'string' && raw.productName.trim() ? raw.productName.trim() : null;
  const variantLabel = typeof raw.variantLabel === 'string' && raw.variantLabel.trim() ? raw.variantLabel.trim() : null;
  const description =
    typeof raw.description === 'string' && raw.description.trim()
      ? raw.description.trim()
      : productName ?? 'Item';

  return {
    description,
    productId: raw.productId ?? null,
    productName,
    variantLabel,
    quantity: qtyNum !== null && Number.isFinite(qtyNum) ? roundQty(qtyNum) : null,
    unit: normalizeUnit(raw.unit),
    rate: rateNum !== null && Number.isFinite(rateNum) ? roundMoney(rateNum) : null,
    amount: Number.isFinite(amountNum) ? roundMoney(amountNum) : 0,
  };
}

function compareUnits(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  const oa = UNIT_ORDER[a] ?? 100;
  const ob = UNIT_ORDER[b] ?? 100;
  if (oa !== ob) return oa - ob;
  return a.localeCompare(b);
}

/**
 * Aggregates positive item quantities grouped separately by unit and by
 * (product, unit). Never combines incompatible units into a single total.
 */
export function summarizeItemQuantities(
  items: ReadonlyArray<NormalizedTxnItem>,
): {
  unitTotals: UnitQuantityTotal[];
  productTotals: ProductQuantityTotal[];
} {
  const unitBuckets = new Map<string, { unit: string | null; scaledQty: number }>();
  const productBuckets = new Map<
    string,
    {
      productId: string | null;
      productName: string;
      variantLabel: string | null;
      unit: string | null;
      scaledQty: number;
      scaledAmount: number;
    }
  >();

  for (const item of items) {
    if (item.quantity === null || !Number.isFinite(item.quantity) || item.quantity <= 0) continue;

    const scaledQty = Math.round(item.quantity * 1000);
    if (scaledQty <= 0) continue;

    const scaledAmount = Math.round((Number.isFinite(item.amount) ? item.amount : 0) * 100);
    const unitKey = item.unit ?? '__none__';

    const unitBucket = unitBuckets.get(unitKey);
    if (unitBucket) {
      unitBucket.scaledQty += scaledQty;
    } else {
      unitBuckets.set(unitKey, { unit: item.unit, scaledQty });
    }

    const displayName = item.productName ?? item.description ?? 'Item';
    const productIdentity = item.productId ? `id:${item.productId}` : `name:${displayName.toLowerCase()}`;
    const productKey = `${productIdentity}|unit:${unitKey}`;

    const productBucket = productBuckets.get(productKey);
    if (productBucket) {
      productBucket.scaledQty += scaledQty;
      productBucket.scaledAmount += scaledAmount;
    } else {
      productBuckets.set(productKey, {
        productId: item.productId,
        productName: displayName,
        variantLabel: item.variantLabel,
        unit: item.unit,
        scaledQty,
        scaledAmount,
      });
    }
  }

  const unitTotals = [...unitBuckets.values()]
    .sort((a, b) => compareUnits(a.unit, b.unit))
    .map((b) => ({
      unit: b.unit,
      quantity: b.scaledQty / 1000,
    }));

  const productTotals = [...productBuckets.values()]
    .sort((a, b) => {
      const unitCmp = compareUnits(a.unit, b.unit);
      if (unitCmp !== 0) return unitCmp;
      return a.productName.localeCompare(b.productName);
    })
    .map((b) => ({
      productId: b.productId,
      productName: b.productName,
      variantLabel: b.variantLabel,
      unit: b.unit,
      quantity: b.scaledQty / 1000,
      amount: b.scaledAmount / 100,
    }));

  return { unitTotals, productTotals };
}
