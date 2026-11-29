import { client, isDbConfigured } from '@/db';
import { getTestPromoConfig } from '@/lib/promocode';
import {
  WHOLESALE_COURIER_MIN_QTY,
  WHOLESALE_COURIER_MIN_TOTAL,
  resolveProductDisplayPrice,
  evaluateDeliveryRules,
  type ResolvedDisplayPricing,
  type DeliveryEvaluation,
} from '@/lib/pricing-rules';

export {
  WHOLESALE_COURIER_MIN_QTY,
  WHOLESALE_COURIER_MIN_TOTAL,
  resolveProductDisplayPrice,
  evaluateDeliveryRules,
  type ResolvedDisplayPricing,
  type DeliveryEvaluation,
};

export interface CheckoutQuoteResult {
  valid: boolean;
  status?: number;
  error?: string;
  pricingTier: 'retail' | 'wholesale';
  isTestOrder: boolean;
  items: Array<{
    id: string;
    name: string;
    price: number;
    retailPrice: number;
    quantity: number;
    image: string;
    article: string;
    oem: string;
    brand: string;
  }>;
  totalQty: number;
  rawItemsTotal: number;
  promoDiscount: number;
  itemsPriceAfterDiscount: number;
  deliveryCost: number;
  finalAmount: number;
  promoId?: string;
  promoCode?: string;
}

/**
 * Authoritative server-side checkout pricing, stock, promocode, and wholesale delivery verifier.
 */
export async function computeServerOrderQuote(params: {
  items: Array<{ id: string; quantity?: number; name?: string }>;
  promoCode?: string | null;
  deliveryMethod?: string | null;
  city?: string | null;
  isWholesale: boolean;
  callerUid?: string | null;
  callerEmail?: string | null;
  skipStockCheck?: boolean;
}): Promise<CheckoutQuoteResult> {
  const { items, promoCode, deliveryMethod, city, isWholesale, callerUid, callerEmail } = params;
  const pricingTier = isWholesale ? 'wholesale' : 'retail';

  if (!Array.isArray(items) || items.length === 0) {
    return {
      valid: false,
      status: 400,
      error: 'Корзина пуста',
      pricingTier,
      isTestOrder: false,
      items: [],
      totalQty: 0,
      rawItemsTotal: 0,
      promoDiscount: 0,
      itemsPriceAfterDiscount: 0,
      deliveryCost: 0,
      finalAmount: 0,
    };
  }

  const testPromo = promoCode ? getTestPromoConfig(promoCode) : null;
  const isTestOrder = Boolean(testPromo);

  if (!isDbConfigured() || !client) {
    return {
      valid: false,
      status: 503,
      error: 'База данных недоступна',
      pricingTier,
      isTestOrder,
      items: [],
      totalQty: 0,
      rawItemsTotal: 0,
      promoDiscount: 0,
      itemsPriceAfterDiscount: 0,
      deliveryCost: 0,
      finalAmount: 0,
    };
  }

  const itemIds = Array.from(
    new Set(items.map((i) => (typeof i?.id === 'string' ? i.id.trim() : '')).filter(Boolean))
  );
  if (itemIds.length === 0) {
    return {
      valid: false,
      status: 400,
      error: 'Некорректный состав заказа',
      pricingTier,
      isTestOrder,
      items: [],
      totalQty: 0,
      rawItemsTotal: 0,
      promoDiscount: 0,
      itemsPriceAfterDiscount: 0,
      deliveryCost: 0,
      finalAmount: 0,
    };
  }

  const rows = await client`
    SELECT id, title, price, wholesale_price, old_price, stock_quantity, in_stock,
           clean_oem_number, original_oem, brand, image
    FROM my_sklad_products
    WHERE id IN ${client(itemIds)};
  `;

  const rowMap = new Map<string, any>();
  for (const r of rows) {
    rowMap.set(r.id, r);
  }

  const resolvedItems: CheckoutQuoteResult['items'] = [];
  let rawItemsTotal = 0;
  let totalQty = 0;

  // Aggregate requested qty per product id so duplicate rows cannot bypass stock
  const totalQtyByProduct = new Map<string, number>();
  for (const item of items) {
    const qty = Math.max(1, Math.floor(Number(item.quantity) || 1));
    totalQtyByProduct.set(item.id, (totalQtyByProduct.get(item.id) || 0) + qty);
  }

  for (const item of items) {
    const dbItem = rowMap.get(item.id);
    if (!dbItem) {
      return {
        valid: false,
        status: 400,
        error: `Товар "${item.name || item.id}" не найден в каталоге`,
        pricingTier,
        isTestOrder,
        items: [],
        totalQty: 0,
        rawItemsTotal: 0,
        promoDiscount: 0,
        itemsPriceAfterDiscount: 0,
        deliveryCost: 0,
        finalAmount: 0,
      };
    }

    const qty = Math.max(1, Math.floor(Number(item.quantity) || 1));
    const aggQty = totalQtyByProduct.get(item.id) || qty;
    const stockQty = Math.max(0, Number(dbItem.stock_quantity) || 0);

    if (!isTestOrder && !params.skipStockCheck && (!dbItem.in_stock || stockQty < aggQty)) {
      return {
        valid: false,
        status: 400,
        error: `Товара "${dbItem.title}" недостаточно на складе. В наличии: ${stockQty} шт., запрошено: ${aggQty} шт.`,
        pricingTier,
        isTestOrder,
        items: [],
        totalQty: 0,
        rawItemsTotal: 0,
        promoDiscount: 0,
        itemsPriceAfterDiscount: 0,
        deliveryCost: 0,
        finalAmount: 0,
      };
    }

    const pricing = resolveProductDisplayPrice({
      retailPrice: Number(dbItem.price) || 0,
      wholesalePrice: dbItem.wholesale_price ? Number(dbItem.wholesale_price) : null,
      oldPrice: dbItem.old_price ? Number(dbItem.old_price) : null,
      isWholesale,
    });

    if (pricing.price <= 0) {
      return {
        valid: false,
        status: 400,
        error: `Некорректная цена товара "${dbItem.title}"`,
        pricingTier,
        isTestOrder,
        items: [],
        totalQty: 0,
        rawItemsTotal: 0,
        promoDiscount: 0,
        itemsPriceAfterDiscount: 0,
        deliveryCost: 0,
        finalAmount: 0,
      };
    }

    rawItemsTotal += pricing.price * qty;
    totalQty += qty;

    resolvedItems.push({
      id: dbItem.id,
      name: dbItem.title,
      price: pricing.price,
      retailPrice: pricing.retailPrice,
      quantity: qty,
      image: dbItem.image || '',
      article: dbItem.clean_oem_number || dbItem.original_oem || '',
      oem: dbItem.clean_oem_number || '',
      brand: dbItem.brand || '',
    });
  }

  if (testPromo) {
    return {
      valid: true,
      pricingTier,
      isTestOrder: true,
      items: resolvedItems,
      totalQty,
      rawItemsTotal,
      promoDiscount: Math.max(0, rawItemsTotal - testPromo.targetPrice),
      itemsPriceAfterDiscount: testPromo.targetPrice,
      deliveryCost: 0,
      finalAmount: testPromo.targetPrice,
      promoCode: promoCode?.trim(),
    };
  }

  const deliveryEval = evaluateDeliveryRules({
    totalQty,
    itemsTotal: rawItemsTotal,
    city,
    deliveryMethod,
    isWholesale,
  });

  if (deliveryMethod === 'courier' && !deliveryEval.courierAvailable) {
    return {
      valid: false,
      status: 400,
      error: deliveryEval.reason || 'Доставка курьером недоступна для данного заказа',
      pricingTier,
      isTestOrder: false,
      items: resolvedItems,
      totalQty,
      rawItemsTotal,
      promoDiscount: 0,
      itemsPriceAfterDiscount: rawItemsTotal,
      deliveryCost: 0,
      finalAmount: rawItemsTotal,
    };
  }

  let promoDiscount = 0;
  let appliedPromoId: string | undefined;
  let appliedPromoCode: string | undefined;

  if (promoCode && typeof promoCode === 'string' && promoCode.trim().length > 0) {
    const promoRows = await client`
      SELECT id, code, type, value, min_cart_total, max_cart_total, max_discount,
             target_audience, bound_user_id, bound_emails, usage_limit, used_count, is_active
      FROM promocodes
      WHERE LOWER(code) = LOWER(${promoCode.trim()}) AND is_active = true
      LIMIT 1;
    `;

    if (promoRows && promoRows.length > 0) {
      const p = promoRows[0];
      const minCart = Number(p.min_cart_total) || 0;
      const maxCart = p.max_cart_total ? Number(p.max_cart_total) : null;
      const meetsMin = rawItemsTotal >= minCart;
      const meetsMax = !maxCart || rawItemsTotal <= maxCart;
      const notExhausted = !p.usage_limit || Number(p.used_count) < Number(p.usage_limit);

      const audienceOk =
        p.target_audience === 'all' ||
        (p.target_audience === 'wholesale' && isWholesale) ||
        (p.target_audience === 'retail' && !isWholesale);

      const boundEmails: string[] = Array.isArray(p.bound_emails)
        ? p.bound_emails.map((e: any) => String(e).toLowerCase().trim())
        : [];
      const hasBinding = boundEmails.length > 0 || Boolean(p.bound_user_id);
      const cleanEmail = (callerEmail || '').trim().toLowerCase();
      const bindingOk =
        !hasBinding ||
        Boolean(cleanEmail && boundEmails.includes(cleanEmail)) ||
        Boolean(callerUid && p.bound_user_id && String(p.bound_user_id) === String(callerUid));

      if (meetsMin && meetsMax && notExhausted && audienceOk && bindingOk) {
        if (p.type === 'percent') {
          promoDiscount = Math.round((rawItemsTotal * Number(p.value)) / 100);
          if (p.max_discount && promoDiscount > Number(p.max_discount)) {
            promoDiscount = Number(p.max_discount);
          }
        } else {
          promoDiscount = Math.min(rawItemsTotal, Number(p.value));
        }
        appliedPromoId = p.id;
        appliedPromoCode = p.code;
      }
    }
  }

  const itemsPriceAfterDiscount = Math.max(0, rawItemsTotal - promoDiscount);
  const finalAmount = Math.round(itemsPriceAfterDiscount + deliveryEval.deliveryCost);

  return {
    valid: true,
    pricingTier,
    isTestOrder: false,
    items: resolvedItems,
    totalQty,
    rawItemsTotal,
    promoDiscount,
    itemsPriceAfterDiscount,
    deliveryCost: deliveryEval.deliveryCost,
    finalAmount,
    promoId: appliedPromoId,
    promoCode: appliedPromoCode,
  };
}
