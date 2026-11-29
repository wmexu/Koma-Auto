import { NextResponse } from 'next/server';
import { getAuthenticatedUserFromRequest } from '@/lib/auth-session';
import { computeServerOrderQuote } from '@/lib/pricing';
import {
  generateInvoiceId,
  generateSecretHash,
  getEpayToken,
  buildDirectPaymentUrl,
  transliterate,
  EpayPaymentObject,
} from '@/lib/epay';
import { getTestPromoConfig } from '@/lib/promocode';
import { getProductsByIdsFromDb } from '@/lib/products-db';
import { client, isDbConfigured } from '@/db';
import { resolveAndEnsureUserId } from '@/lib/db-users';
import { isKillSwitchActive } from '@/lib/system-settings';

export async function POST(request: Request) {
  try {
    // 0. Emergency Kill-Switch Check
    const killSwitch = await isKillSwitchActive();
    if (killSwitch) {
      return NextResponse.json(
        { error: 'Приём заказов на сайте временно приостановлен администрацией магазина.' },
        { status: 503 }
      );
    }

    const body = await request.json();
    const {
      amount,
      name,
      phone,
      email,
      origin,
      deliveryMethod,
      city,
      comment,
      items,
      promoCode,
      userId,
      address,
    } = body;

    const viewer = await getAuthenticatedUserFromRequest(request);
    if (viewer?.isBlocked) {
      return NextResponse.json({ error: 'Аккаунт заблокирован' }, { status: 403 });
    }
    if (
      userId &&
      (!viewer || (String(userId) !== viewer.uid && !['director', 'manager'].includes(viewer.role)))
    ) {
      return NextResponse.json(
        { error: 'Требуется авторизация для оформления заказа' },
        { status: viewer ? 403 : 401 }
      );
    }

    if (!phone) {
      return NextResponse.json({ error: 'Телефон обязателен для оформления' }, { status: 400 });
    }

    const trustedUserId = viewer?.uid || null;
    const isWholesale = Boolean(viewer?.isWholesale);
    const customerEmail = (viewer?.email || email || `customer@koma.kz`).toLowerCase().trim();

    const quote = await computeServerOrderQuote({
      items: Array.isArray(items) ? items : [],
      promoCode,
      deliveryMethod: deliveryMethod || 'pickup',
      city: city || 'Алматы',
      isWholesale,
      callerUid: trustedUserId,
      callerEmail: customerEmail,
    });

    if (!quote.valid) {
      return NextResponse.json(
        { error: quote.error || 'Невозможно оформить заказ' },
        { status: quote.status || 400 }
      );
    }

    const isTestOrder = quote.isTestOrder;
    const effectiveAmount = quote.finalAmount;

    if (!effectiveAmount || effectiveAmount <= 0) {
      return NextResponse.json({ error: 'Сумма заказа должна быть больше нуля' }, { status: 400 });
    }

    const terminal = process.env.HALYK_EPAY_TERMINAL_ID;
    const clientSecret = process.env.HALYK_EPAY_CLIENT_SECRET;

    if (!terminal || !clientSecret) {
      console.error('Halyk ePay credentials are missing in environment variables');
      return NextResponse.json({ error: 'Платежная система временно недоступна (не настроен терминал)' }, { status: 500 });
    }

    const invoiceId = generateInvoiceId();
    const secretHash = generateSecretHash(invoiceId, clientSecret);

    // Guaranteed Pre-Insert into Neon PostgreSQL for instant CRM visibility
    if (isDbConfigured() && client) {
      try {
        const orderId = String(invoiceId);
        const finalEmail = (viewer?.email || email || `customer_${orderId}@koma.kz`).toLowerCase().trim();
        const customerName = name || 'Покупатель';
        const customerPhone = phone || '';
        const cleanAddress = address || (deliveryMethod === 'courier' ? `г. ${city || 'Алматы'}` : 'Самовывоз: г. Алматы, Car City 1 ярус Подвал');
        const cleanCity = city || 'Алматы';

        const linkedUserId = await resolveAndEnsureUserId(
          trustedUserId,
          finalEmail,
          customerName,
          customerPhone
        );

        await client`
          INSERT INTO orders (
            id, invoice_id, user_id, amount, items_price, delivery_cost,
            delivery_method, payment_method, payment_status, fulfillment_status,
            customer_name, customer_phone, customer_email, delivery_address, city,
            items, warehouse_id, pricing_tier, created_at, updated_at
          ) VALUES (
            ${orderId},
            ${orderId},
            ${linkedUserId},
            ${quote.finalAmount},
            ${quote.itemsPriceAfterDiscount},
            ${quote.deliveryCost},
            ${deliveryMethod || 'pickup'},
            'online',
            'pending',
            'assembling',
            ${customerName},
            ${customerPhone},
            ${finalEmail},
            ${cleanAddress},
            ${cleanCity},
            ${JSON.stringify(quote.items)}::jsonb,
            'car_city_podval',
            ${quote.pricingTier},
            NOW(),
            NOW()
          )
          ON CONFLICT (id) DO UPDATE SET
            amount = EXCLUDED.amount,
            items_price = EXCLUDED.items_price,
            delivery_cost = EXCLUDED.delivery_cost,
            items = EXCLUDED.items,
            pricing_tier = EXCLUDED.pricing_tier,
            updated_at = NOW();
        `;
      } catch (neonErr) {
        console.error('[Epay create-payment] Postgres pre-insert error:', neonErr);
      }
    }

    // Mirror to Firestore
    try {
      const { db } = await import('@/lib/firebase');
      const { doc, setDoc } = await import('firebase/firestore');
      const orderData = {
        id: invoiceId,
        invoiceId: invoiceId,
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 20 * 60 * 1000).toISOString(),
        status: 'pending',
        amount: quote.finalAmount,
        itemsPrice: quote.itemsPriceAfterDiscount,
        deliveryCost: quote.deliveryCost,
        deliveryMethod: deliveryMethod || 'pickup',
        address: address || '',
        city: city || 'Алматы',
        customer: {
          name: name || 'Покупатель',
          phone: phone || '',
          email: viewer?.email || email || '',
          comment: comment || '',
        },
        paymentMethod: 'online',
        items: quote.items,
        userId: trustedUserId,
        pricingTier: quote.pricingTier,
        isTestOrder: isTestOrder,
        promoCode: quote.promoCode || (quote.isTestOrder ? promoCode : undefined),
      };
      await setDoc(doc(db, 'orders', invoiceId), orderData, { merge: true }).catch(() => {});
    } catch (fbErr) {
      console.warn('[Epay create-payment] Firestore pre-insert warning:', fbErr);
    }

    // Determine return and webhook links
    const clientOrigin = origin || process.env.NEXT_PUBLIC_SITE_URL || 'https://koma.com.kz';
    const backLink = `${clientOrigin}/checkout/success?orderId=${invoiceId}&status=success`;
    const failureBackLink = `${clientOrigin}/checkout?orderId=${invoiceId}&status=fail`;

    // Note: ePay webhook postLink must be accessible over the internet
    const isLocal = clientOrigin.includes('localhost') || clientOrigin.includes('192.168.') || clientOrigin.includes('127.0.0.1');
    const postLink = isLocal
      ? 'https://koma.com.kz/api/epay/postlink'
      : `${clientOrigin}/api/epay/postlink`;

    // 1. Fetch token from Halyk ePay
    const tokenData = await getEpayToken({
      invoiceId,
      amount: effectiveAmount,
      secretHash,
      postLink,
      failurePostLink: postLink,
    });

    const latinName = transliterate(name || 'Customer');
    const cleanPhone = phone ? phone.replace(/\D/g, '') : '';

    const description = isTestOrder
      ? `[ТЕСТ] Проверка ePay №${invoiceId}`.substring(0, 120)
      : `Оплата заказа №${invoiceId} в koma.com.kz`.substring(0, 120);

    // 2. Assemble payment object according to Halyk ePay specification
    const paymentObject: EpayPaymentObject = {
      invoiceId,
      invoiceIdAlt: invoiceId,
      backLink,
      failureBackLink,
      autoBackLink: true,
      postLink,
      failurePostLink: postLink,
      language: 'rus',
      description,
      terminal,
      amount: effectiveAmount,
      currency: 'KZT',
      phone: cleanPhone || undefined,
      name: latinName || undefined,
      email: email || undefined,
      auth: tokenData,
    };

    // 3. Generate direct payment URL for fallback or direct navigation
    const paymentUrl = buildDirectPaymentUrl(paymentObject);

    return NextResponse.json({
      success: true,
      invoiceId,
      paymentObject,
      paymentUrl,
      quote: {
        items: quote.items,
        itemsPrice: quote.itemsPriceAfterDiscount,
        deliveryCost: quote.deliveryCost,
        amount: quote.finalAmount,
        pricingTier: quote.pricingTier,
      },
    });
  } catch (error: any) {
    console.error('Error creating Halyk ePay payment:', error);
    return NextResponse.json(
      { error: error?.message || 'Ошибка инициализации платежа ePay' },
      { status: 500 }
    );
  }
}
