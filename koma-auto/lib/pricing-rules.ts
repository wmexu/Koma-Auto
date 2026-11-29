export const WHOLESALE_COURIER_MIN_QTY = 5;
export const WHOLESALE_COURIER_MIN_TOTAL = 20000;

export interface ResolvedDisplayPricing {
  price: number;
  oldPrice?: number;
  retailPrice: number;
  isSale: boolean;
}

/**
 * Resolves displayed price and crossed-out oldPrice for retail vs wholesale viewers.
 * Wholesale displays wholesale_price (fallback retail) and crosses out max(retailPrice, marketingOldPrice).
 */
export function resolveProductDisplayPrice(params: {
  retailPrice: number;
  wholesalePrice?: number | null;
  oldPrice?: number | null;
  isWholesale?: boolean;
}): ResolvedDisplayPricing {
  const retailPrice = Math.max(0, Number(params.retailPrice) || 0);
  const rawWholesale = Number(params.wholesalePrice) || 0;
  const rawOld = Number(params.oldPrice) || 0;
  const isSale = rawOld > retailPrice;

  if (!params.isWholesale) {
    return {
      price: retailPrice,
      oldPrice: rawOld > retailPrice ? rawOld : undefined,
      retailPrice,
      isSale,
    };
  }

  const effectivePrice =
    rawWholesale > 0 ? Math.min(rawWholesale, retailPrice) : retailPrice;
  const candidateOld = Math.max(retailPrice, rawOld);

  return {
    price: effectivePrice,
    oldPrice: candidateOld > effectivePrice ? candidateOld : undefined,
    retailPrice,
    isSale,
  };
}

export interface DeliveryEvaluation {
  courierAvailable: boolean;
  wholesaleCourierBlocked: boolean;
  regionalCourierBlocked: boolean;
  deliveryCost: number;
  reason?: string;
}

/**
 * Unified delivery availability and fee rules shared by UI and checkout APIs.
 */
export function evaluateDeliveryRules(params: {
  totalQty: number;
  itemsTotal: number;
  city?: string | null;
  deliveryMethod?: string | null;
  isWholesale?: boolean;
}): DeliveryEvaluation {
  const totalQty = Math.max(0, Number(params.totalQty) || 0);
  const itemsTotal = Math.max(0, Number(params.itemsTotal) || 0);
  const isWholesale = Boolean(params.isWholesale);
  const normalizedCity = (params.city || '').trim().toLowerCase();
  const isNonAlmatyCity =
    normalizedCity !== '' &&
    (!normalizedCity.includes('алмат') || normalizedCity.includes('область'));

  const wholesaleCourierBlocked =
    isWholesale &&
    (totalQty < WHOLESALE_COURIER_MIN_QTY || itemsTotal < WHOLESALE_COURIER_MIN_TOTAL);

  const regionalCourierBlocked = isNonAlmatyCity && itemsTotal < 150000;
  const courierAvailable = !wholesaleCourierBlocked && !regionalCourierBlocked;

  let reason: string | undefined;
  if (wholesaleCourierBlocked) {
    reason = `Для опта от ${WHOLESALE_COURIER_MIN_QTY} шт. и от ${WHOLESALE_COURIER_MIN_TOTAL.toLocaleString('ru-RU')} ₸`;
  } else if (regionalCourierBlocked) {
    reason = 'Для доставки в этот регион закажите от 150.000 тенге';
  }

  let deliveryCost = 0;
  if (params.deliveryMethod === 'courier' && courierAvailable) {
    deliveryCost = isNonAlmatyCity ? 0 : itemsTotal >= 75000 ? 0 : 2000;
  }

  return {
    courierAvailable,
    wholesaleCourierBlocked,
    regionalCourierBlocked,
    deliveryCost,
    reason,
  };
}
