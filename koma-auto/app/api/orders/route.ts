import { NextResponse } from 'next/server';
import { getAuthenticatedUserFromRequest } from '@/lib/auth-session';
import { computeServerOrderQuote } from '@/lib/pricing';
import { db } from '@/lib/firebase';
import { doc, getDoc, setDoc, updateDoc, collection, query, where, getDocs } from 'firebase/firestore';
import { Order, OrderStatus } from '@/lib/order-types';
import { createMoySkladOrder, notifyMoySkladOrderPaid, markMoySkladOrderCancelled } from '@/lib/moysklad-order';
import { verifyEpayPayment } from '@/lib/epay-refund';
import { client, isDbConfigured } from '@/db';
import { resolveAndEnsureUserId } from '@/lib/db-users';
import { verifyStaffSession, getVerifiedCallerUid } from '@/lib/admin-auth';
import { isKillSwitchActive } from '@/lib/system-settings';
import { getOrderPickupCode } from '@/lib/pickup-code';
import { getTestPromoConfig } from '@/lib/promocode';

interface OrderRateLimitEntry {
  timestamps: number[];
  lastOrderHash?: string;
  lastResponse?: any;
}
const orderRateLimits = new Map<string, OrderRateLimitEntry>();
const RATE_LIMIT_WINDOW_MS = 60 * 1000; // 60 seconds
const MAX_ORDERS_PER_WINDOW = 3; // Max 3 order attempts per minute per IP
const DOUBLE_CLICK_WINDOW_MS = 6 * 1000; // 6 seconds debounce window

let lastCleanup = Date.now();
function cleanupRateLimits() {
  const now = Date.now();
  if (now - lastCleanup < 5 * 60 * 1000) return;
  lastCleanup = now;
  for (const [ip, entry] of orderRateLimits.entries()) {
    entry.timestamps = entry.timestamps.filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
    if (entry.timestamps.length === 0) {
      orderRateLimits.delete(ip);
    }
  }
}

function getClientIp(request: Request): string {
  const forwarded = request.headers.get('x-forwarded-for');
  if (forwarded) {
    return forwarded.split(',')[0].trim();
  }
  const realIp = request.headers.get('x-real-ip');
  if (realIp) return realIp.trim();
  const cfIp = request.headers.get('cf-connecting-ip');
  if (cfIp) return cfIp.trim();
  return 'unknown-ip';
}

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

    // IP Rate Limiter & Flood Protection Guard
    const clientIp = getClientIp(request);
    const now = Date.now();
    cleanupRateLimits();

    let clientEntry = orderRateLimits.get(clientIp);
    if (!clientEntry) {
      clientEntry = { timestamps: [] };
      orderRateLimits.set(clientIp, clientEntry);
    }

    clientEntry.timestamps = clientEntry.timestamps.filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
    if (clientEntry.timestamps.length >= MAX_ORDERS_PER_WINDOW) {
      console.warn(`[Orders Rate Limit] IP ${clientIp} exceeded order creation limit (${clientEntry.timestamps.length}/${MAX_ORDERS_PER_WINDOW} per min)`);
      return NextResponse.json(
        { error: 'Слишком много попыток оформления заказа. Пожалуйста, подождите одну минуту перед следующим заказом.' },
        { status: 429 }
      );
    }

    const order = (await request.json()) as Order;

    if (!order || !order.id) {
      return NextResponse.json({ error: 'Некорректные данные заказа' }, { status: 400 });
    }

    const viewer = await getAuthenticatedUserFromRequest(request);
    if (viewer?.isBlocked) {
      return NextResponse.json({ error: 'Аккаунт заблокирован' }, { status: 403 });
    }

    const claimedUserId = order.userId || order.userAccountDetails?.uid || null;
    if (
      claimedUserId &&
      (!viewer || (String(claimedUserId) !== viewer.uid && !['director', 'manager'].includes(viewer.role)))
    ) {
      return NextResponse.json(
        { error: 'Требуется авторизация для оформления заказа' },
        { status: viewer ? 403 : 401 }
      );
    }
    const trustedUserId = viewer?.uid || null;
    const isWholesale = Boolean(viewer?.isWholesale);

    // Double-click debounce / deduplication guard
    const orderDedupeHash = `${viewer?.uid || 'guest'}_${order.customer?.phone || ''}_${order.amount || 0}_${Array.isArray(order.items) ? order.items.length : 0}`;
    const lastTimestamp = clientEntry.timestamps[clientEntry.timestamps.length - 1] || 0;
    if (
      clientEntry.lastOrderHash === orderDedupeHash &&
      now - lastTimestamp < DOUBLE_CLICK_WINDOW_MS &&
      clientEntry.lastResponse
    ) {
      console.log(`[Orders Debounce] Deduplicated rapid repeat order click from IP ${clientIp}. Reusing recent order result.`);
      return NextResponse.json(clientEntry.lastResponse);
    }

    clientEntry.timestamps.push(now);
    clientEntry.lastOrderHash = orderDedupeHash;

    // Strict Financial Security: On creation, orders MUST ALWAYS have status 'pending'
    // A client can never inject or bypass payment by sending { status: 'paid' } or { paymentStatus: 'paid' }
    order.status = 'pending';
    (order as any).paymentStatus = 'pending';
    order.notificationSent = false;
    order.pickupCode = getOrderPickupCode(order.id, order.pickupCode);
    order.userId = trustedUserId;
    if (order.userAccountDetails && trustedUserId) {
      order.userAccountDetails = {
        ...order.userAccountDetails,
        uid: trustedUserId,
        email: viewer?.email || order.userAccountDetails.email,
      };
    } else if (!trustedUserId) {
      order.userAccountDetails = null;
    }

    // 1. Authoritative Server Quote & Neon PostgreSQL Persist
    if (isDbConfigured() && client) {
      try {
        const orderId = String(order.id);
        const customerEmail = (viewer?.email || order.customer?.email || order.userAccountDetails?.email || `customer_${orderId}@koma.kz`).toLowerCase().trim();
        const customerName = order.customer?.name || order.userAccountDetails?.displayName || 'Покупатель';
        const customerPhone = order.customer?.phone || '';

        const existingRows = await client`
          SELECT id, payment_method, payment_status, amount, items_price, delivery_cost, pricing_tier, items, user_id
          FROM orders
          WHERE id = ${orderId}
          LIMIT 1;
        `;
        const existingOrder = existingRows && existingRows.length > 0 ? existingRows[0] : null;

        if (existingOrder && (existingOrder.payment_method === 'online' || existingOrder.payment_status === 'paid')) {
          // Do not let client POST overwrite an existing online/paid order's authoritative server totals or double-count promos
          order.amount = Number(existingOrder.amount) || order.amount;
          order.itemsPrice = Number(existingOrder.items_price) || order.itemsPrice;
          order.deliveryCost = Number(existingOrder.delivery_cost) || 0;
          order.pricingTier = existingOrder.pricing_tier === 'wholesale' ? 'wholesale' : 'retail';
          if (Array.isArray(existingOrder.items)) {
            order.items = existingOrder.items;
          }
        } else {
          const quote = await computeServerOrderQuote({
            items: Array.isArray(order.items) ? order.items : [],
            promoCode: order.promoCode,
            deliveryMethod: order.deliveryMethod || 'pickup',
            city: order.city || 'Алматы',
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

          order.items = quote.items;
          order.itemsPrice = quote.itemsPriceAfterDiscount;
          order.deliveryCost = quote.deliveryCost;
          order.amount = quote.finalAmount;
          order.pricingTier = quote.pricingTier;
          order.isTestOrder = quote.isTestOrder;
          order.promoCode = quote.promoCode || (quote.isTestOrder ? order.promoCode : undefined);

          if (quote.promoId && order.paymentMethod !== 'online') {
            await client`
              UPDATE promocodes
              SET used_count = used_count + 1
              WHERE id = ${quote.promoId} AND (usage_limit IS NULL OR used_count < usage_limit);
            `;
          }

          const linkedUserId = await resolveAndEnsureUserId(
            trustedUserId,
            customerEmail,
            customerName,
            customerPhone
          );

          const validCreatedAtIso = order.createdAt && !isNaN(new Date(order.createdAt).getTime())
            ? new Date(order.createdAt).toISOString()
            : new Date().toISOString();

          await client`
            INSERT INTO orders (
              id, invoice_id, user_id, amount, items_price, delivery_cost,
              delivery_method, payment_method, payment_status, fulfillment_status,
              customer_name, customer_phone, customer_email, kaspi_phone,
              delivery_address, city, items, warehouse_id, pricing_tier, created_at, updated_at
            ) VALUES (
              ${orderId},
              ${order.invoiceId || orderId},
              ${linkedUserId},
              ${quote.finalAmount},
              ${quote.itemsPriceAfterDiscount},
              ${quote.deliveryCost},
              ${order.deliveryMethod || 'pickup'},
              ${order.paymentMethod || 'online'},
              'pending',
              ${order.fulfillmentStatus || 'assembling'},
              ${customerName},
              ${customerPhone},
              ${customerEmail},
              ${order.kaspiPhone || null},
              ${order.address || ''},
              ${order.city || 'Алматы'},
              ${JSON.stringify(quote.items)}::jsonb,
              'car_city_podval',
              ${quote.pricingTier},
              ${validCreatedAtIso}::timestamptz,
              NOW()
            )
            ON CONFLICT (id) DO UPDATE SET
              kaspi_phone = COALESCE(EXCLUDED.kaspi_phone, orders.kaspi_phone),
              updated_at = NOW();
          `;
        }
      } catch (neonErr: any) {
        console.error('[Orders POST] Neon order insert error:', neonErr);
        return NextResponse.json(
          { error: `Ошибка сохранения заказа в базе данных: ${neonErr?.message || 'Не удалось сохранить заказ'}` },
          { status: 500 }
        );
      }
    }

    // 2. Save in Firestore
    try {
      const orderRef = doc(db, 'orders', order.id);
      await setDoc(orderRef, order, { merge: true });

      if (order.userId) {
        const userOrderRef = doc(db, 'users', order.userId, 'orders', order.id);
        await setDoc(userOrderRef, order, { merge: true });
      }
    } catch (fbErr) {
      console.warn('Firestore order save error (continuing):', fbErr);
    }

    // 3. Create Order in MoySklad (status "Новый", without notification until paid) - Non-blocking
    let moySkladResult = null;
    try {
      moySkladResult = await createMoySkladOrder(order);
    } catch (msErr) {
      console.error('MoySklad order creation exception:', msErr);
    }

    const responsePayload = {
      success: true,
      order,
      moySkladResult,
    };
    if (clientEntry) {
      clientEntry.lastResponse = responsePayload;
    }

    return NextResponse.json(responsePayload);
  } catch (error: any) {
    console.error('Error creating order in API:', error);
    return NextResponse.json(
      { error: error?.message || 'Ошибка обработки заказа' },
      { status: 500 }
    );
  }
}

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const userId = searchParams.get('userId');
    const orderId = searchParams.get('orderId');

    if (orderId) {
      const docSnap = await getDoc(doc(db, 'orders', orderId));
      if (!docSnap.exists()) {
        return NextResponse.json({ error: 'Заказ не найден' }, { status: 404 });
      }
      const orderData = docSnap.data() as Order;

      // Require staff session or verified order owner
      const staffAuth = await verifyStaffSession(request, ['courier', 'manager', 'director']);
      const verifiedUid = await getVerifiedCallerUid(request);
      const isOwner = Boolean(orderData.userId && verifiedUid && orderData.userId === verifiedUid);

      if (!staffAuth.authorized && !isOwner) {
        return NextResponse.json(
          { error: 'Доступ ограничен: требуются права администратора или владельца заказа' },
          { status: 403 }
        );
      }

      return NextResponse.json({
        ...orderData,
        pickupCode: orderData.pickupCode || getOrderPickupCode(orderData.id),
      });
    }

    if (!userId) {
      return NextResponse.json({ error: 'Параметр userId обязателен' }, { status: 400 });
    }

    // Zero-Trust: Caller must cryptographically prove ownership of this userId OR be authorized staff
    const verifiedUid = await getVerifiedCallerUid(request);
    let isOwnerOrStaff = Boolean(verifiedUid && verifiedUid === userId);

    if (!isOwnerOrStaff) {
      const staffAuth = await verifyStaffSession(request, ['courier', 'manager', 'director']);
      isOwnerOrStaff = staffAuth.authorized;
    }

    if (!isOwnerOrStaff) {
      return NextResponse.json({ error: 'Доступ запрещен: просмотр чужих заказов ограничен' }, { status: 403 });
    }

    // 1. Resolve user's authoritative email from PostgreSQL or token
    let userEmail: string | null = null;
    if (isDbConfigured() && client) {
      try {
        const u = await client`SELECT email FROM users WHERE id = ${String(userId)} LIMIT 1`;
        if (u && u.length > 0 && u[0].email) {
          userEmail = u[0].email.toLowerCase().trim();
        }
      } catch (err) {
        console.warn('[Orders GET] User email lookup failed:', err);
      }
    }

    // 2. Automatically link any unlinked orders for this email to the active user ID
    if (userEmail && isDbConfigured() && client) {
      try {
        await client`
          UPDATE orders
          SET user_id = ${String(userId)}
          WHERE customer_email IS NOT NULL 
            AND LOWER(customer_email) = ${userEmail}
            AND (user_id IS NULL OR user_id != ${String(userId)});
        `;
      } catch (relinkErr) {
        console.warn('[Orders GET] Order user_id relink warning:', relinkErr);
      }
    }

    const ordersMap = new Map<string, Order>();

    // 3. Fetch all orders from PostgreSQL (by user_id OR by email)
    if (isDbConfigured() && client) {
      try {
        const dbOrders = await client`
          SELECT *
          FROM orders
          WHERE user_id = ${String(userId)}
             OR (customer_email IS NOT NULL AND LOWER(customer_email) = ${userEmail || ''})
          ORDER BY created_at DESC;
        `;

        for (const row of dbOrders) {
          let items: any[] = [];
          if (Array.isArray(row.items)) {
            items = row.items;
          } else if (typeof row.items === 'string') {
            try { items = JSON.parse(row.items); } catch {}
          }

          const isDeleted = row.fulfillment_status === 'deleted';
          const resolvedStatus: OrderStatus = isDeleted
            ? 'declined'
            : (row.payment_status === 'paid' ? 'paid' : (row.payment_status === 'declined' ? 'declined' : 'pending'));

          const orderObj: Order = {
            id: String(row.id),
            invoiceId: row.invoice_id || String(row.id),
            createdAt: row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString(),
            status: resolvedStatus,
            paymentStatus: row.payment_status || 'pending',
            amount: Number(row.amount) || 0,
            itemsPrice: Number(row.items_price) || Number(row.amount) || 0,
            deliveryCost: Number(row.delivery_cost) || 0,
            deliveryMethod: (row.delivery_method as any) || 'pickup',
            address: row.delivery_address || '',
            city: row.city || 'Алматы',
            customer: {
              name: row.customer_name || 'Покупатель',
              phone: row.customer_phone || '',
              email: row.customer_email || userEmail || '',
            },
            items,
            pickupCode: getOrderPickupCode(String(row.id)),
            fulfillmentStatus: isDeleted ? 'cancelled' : (row.fulfillment_status || 'assembling'),
            customStatusText: isDeleted ? 'Отменен менеджером' : undefined,
            cancelledBy: isDeleted ? 'admin' : undefined,
            cancelledAt: isDeleted ? (row.updated_at ? new Date(row.updated_at).toISOString() : new Date().toISOString()) : undefined,
            userId: row.user_id || String(userId),
            expiresAt: row.payment_method === 'kaspi_pay'
              ? new Date(new Date(row.created_at || Date.now()).getTime() + 30 * 24 * 60 * 60 * 1000).toISOString()
              : new Date(new Date(row.created_at || Date.now()).getTime() + 20 * 60 * 1000).toISOString(),
            paymentMethod: (row.payment_method as any) || 'epay',
            kaspiPhone: row.kaspi_phone || undefined,
          };
          ordersMap.set(String(row.id), orderObj);
        }
      } catch (dbErr) {
        console.warn('[Orders GET] Postgres fetch failed:', dbErr);
      }
    }

    // 4. Also fetch from Firestore and merge
    try {
      const ordersCol = collection(db, 'orders');
      const q = query(ordersCol, where('userId', '==', userId));
      const snapshot = await getDocs(q);

      snapshot.forEach((docSnap) => {
        const data = docSnap.data() as Order;
        const oId = String(data.id || docSnap.id);
        const existing = ordersMap.get(oId);
        ordersMap.set(oId, {
          ...(existing || {}),
          ...data,
          id: oId,
          pickupCode: data.pickupCode || existing?.pickupCode || getOrderPickupCode(oId),
        });
      });

      if (userEmail) {
        try {
          const qEmail = query(ordersCol, where('customer.email', '==', userEmail));
          const emailSnap = await getDocs(qEmail);
          emailSnap.forEach((docSnap) => {
            const data = docSnap.data() as Order;
            const oId = String(data.id || docSnap.id);
            const existing = ordersMap.get(oId);
            ordersMap.set(oId, {
              ...(existing || {}),
              ...data,
              id: oId,
              pickupCode: data.pickupCode || existing?.pickupCode || getOrderPickupCode(oId),
            });
          });
        } catch {
          // ignore compound query restrictions if any
        }
      }
    } catch (fbErr) {
      console.warn('[Orders GET] Firestore fetch failed:', fbErr);
    }

    const ordersList = Array.from(ordersMap.values()).sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );

    return NextResponse.json(ordersList);
  } catch (error: any) {
    console.error('Error fetching orders:', error);
    return NextResponse.json({ error: error?.message || 'Ошибка получения заказов' }, { status: 500 });
  }
}

export async function PATCH(request: Request) {
  try {
    const body = await request.json();
    const { orderId, status } = body as {
      orderId: string;
      status: OrderStatus;
    };

    if (!orderId || !status) {
      return NextResponse.json({ error: 'orderId и status обязательны' }, { status: 400 });
    }

    // Zero-Trust: Load authoritative order strictly from Neon PostgreSQL / Firestore (NEVER trust body.order)
    let dbOrderRow: any = null;
    let dbOrder: Order | null = null;
    if (isDbConfigured() && client) {
      try {
        const ordRows = await client`
          SELECT * FROM orders WHERE id = ${String(orderId)} OR invoice_id = ${String(orderId)} LIMIT 1;
        `;
        if (ordRows && ordRows.length > 0) {
          dbOrderRow = ordRows[0];
          let items: any[] = [];
          if (Array.isArray(dbOrderRow.items)) items = dbOrderRow.items;
          else if (typeof dbOrderRow.items === 'string') {
            try { items = JSON.parse(dbOrderRow.items); } catch {}
          }
          dbOrder = {
            id: String(orderId),
            invoiceId: dbOrderRow.invoice_id || String(orderId),
            createdAt: dbOrderRow.created_at ? new Date(dbOrderRow.created_at).toISOString() : new Date().toISOString(),
            expiresAt: new Date(Date.now() + 20 * 60 * 1000).toISOString(),
            status: dbOrderRow.payment_status === 'paid' ? 'paid' : 'pending',
            amount: Number(dbOrderRow.amount) || 0,
            itemsPrice: Number(dbOrderRow.items_price) || Number(dbOrderRow.amount) || 0,
            deliveryCost: Number(dbOrderRow.delivery_cost) || 0,
            pricingTier: dbOrderRow.pricing_tier === 'wholesale' ? 'wholesale' : 'retail',
            deliveryMethod: (dbOrderRow.delivery_method as any) || 'pickup',
            address: dbOrderRow.delivery_address || 'Самовывоз: Car City',
            city: dbOrderRow.city || 'Алматы',
            customer: {
              name: dbOrderRow.customer_name || 'Покупатель',
              phone: dbOrderRow.customer_phone || '',
              email: dbOrderRow.customer_email || '',
            },
            paymentMethod: (dbOrderRow.payment_method as any) || 'online',
            items,
            userId: dbOrderRow.user_id || null,
            notificationSent: dbOrderRow.payment_status === 'paid',
          };
        }
      } catch (dbErr) {
        console.warn('[Orders PATCH] Neon read failed:', dbErr);
      }
    }

    let fsOrder: Order | null = null;
    try {
      const orderRef = doc(db, 'orders', orderId);
      const snap = await getDoc(orderRef);
      if (snap.exists()) {
        fsOrder = snap.data() as Order;
      }
    } catch (fbErr) {
      console.warn('[Orders PATCH] Firestore read failed:', fbErr);
    }

    const targetOrder: Order | null = dbOrder || fsOrder;

    // STRICT ZERO-TRUST SECURITY GATE:
    // Only two status transitions are permitted via this endpoint:
    // 1. 'paid' -> MUST be verified directly against Halyk Bank ePay processing API!
    // 2. 'declined' -> MUST be authorized by verified staff or verified order owner!
    // Any other status change (e.g. 'in_assembly', 'ready', 'picked_up') MUST go through /api/admin/orders or /api/orders/verify-pickup!
    if (status === 'paid') {
      const epayCheck = await verifyEpayPayment(orderId);
      if (!epayCheck.paid) {
        console.warn(`[Security Alert] Rejected unverified 'paid' status update for order ${orderId} (Halyk transaction not confirmed)`);
        return NextResponse.json(
          { error: 'Отказано: платёж не подтверждён процессингом банка Halyk ePay' },
          { status: 403 }
        );
      }

      const expectedOrderAmount = Number(dbOrderRow?.amount ?? fsOrder?.amount ?? 0);
      if (expectedOrderAmount > 0 && (!epayCheck.amount || Number(epayCheck.amount) < expectedOrderAmount)) {
        console.warn(
          `[Security Alert] Rejected payment with insufficient amount for order ${orderId}: paid=${epayCheck.amount}, expected=${expectedOrderAmount}`
        );
        return NextResponse.json(
          { error: 'Отказано: оплаченная сумма не совпадает с суммой заказа' },
          { status: 403 }
        );
      }

      const alreadyPaid = String(dbOrderRow?.payment_status || '').toLowerCase() === 'paid';

      if (alreadyPaid) {
        console.log(`[Orders PATCH] Order #${orderId} already processed as paid. Skipping duplicate notification.`);
      } else {
        if (targetOrder) {
          await notifyMoySkladOrderPaid({
            ...targetOrder,
            status: 'paid',
            notificationSent: true,
          });
        } else {
          const fallbackOrder: Order = {
            id: orderId,
            invoiceId: orderId,
            createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 20 * 60 * 1000).toISOString(),
            status: 'paid',
            amount: epayCheck.amount || 0,
            itemsPrice: epayCheck.amount || 0,
            deliveryCost: 0,
            deliveryMethod: 'pickup',
            address: 'Адрес из заказа',
            customer: {
              name: epayCheck.name || 'Покупатель',
              phone: epayCheck.phone || '',
              email: epayCheck.email || '',
            },
            paymentMethod: 'online',
            items: [],
            notificationSent: true,
          };
          await notifyMoySkladOrderPaid(fallbackOrder);
        }
      }
    } else if (status === 'declined') {
      const staffAuth = await verifyStaffSession(request, ['director', 'manager']);
      const verifiedUid = await getVerifiedCallerUid(request);
      const isOwner = Boolean(targetOrder?.userId && verifiedUid && targetOrder.userId === verifiedUid);

      if (!staffAuth.authorized && !isOwner) {
        return NextResponse.json(
          { error: 'Отказано: отменять заказ могут только уполномоченные сотрудники или владелец заказа' },
          { status: 403 }
        );
      }

      try {
        await markMoySkladOrderCancelled(orderId, 'Оплата не прошла или заказ отклонен');
      } catch (e) {
        console.warn('Failed to mark MoySklad order as cancelled:', e);
      }
    } else {
      return NextResponse.json(
        { error: 'Недопустимый переход статуса через публичный интерфейс. Используйте служебный терминал.' },
        { status: 403 }
      );
    }

    // ONLY NOW — after all cryptographic & bank verification checks have succeeded — update Firestore!
    try {
      const orderRef = doc(db, 'orders', orderId);
      await updateDoc(orderRef, {
        status,
        ...(status === 'paid' ? { notificationSent: true } : {}),
      }).catch(() => {});

      if (targetOrder?.userId) {
        const userOrderRef = doc(db, 'users', targetOrder.userId, 'orders', orderId);
        await updateDoc(userOrderRef, {
          status,
          ...(status === 'paid' ? { notificationSent: true } : {}),
        }).catch(() => {});
      }
    } catch (fbErr) {
      console.warn('[Orders PATCH] Firestore access skipped/failed:', fbErr);
    }

    // Mirror status to Neon DB (Guaranteed Update or Upsert)
    if (isDbConfigured() && client) {
      try {
        const rows = await client`
          UPDATE orders
          SET payment_status = ${status === 'paid' ? 'paid' : status === 'declined' ? 'failed' : 'pending'},
              updated_at = NOW()
          WHERE id = ${orderId} OR invoice_id = ${orderId}
          RETURNING id;
        `;

        if ((!rows || rows.length === 0) && status === 'paid') {
          // Order missing in PostgreSQL: recover and insert now
          const ord = targetOrder;
          const ordEmail = (ord?.customer?.email || ord?.userAccountDetails?.email || `customer_${orderId}@koma.kz`).toLowerCase().trim();
          const ordName = ord?.customer?.name || ord?.userAccountDetails?.displayName || 'Покупатель';
          const ordPhone = ord?.customer?.phone || '';
          const ordUserId = ord?.userId || ord?.userAccountDetails?.uid || null;

          const linkedUserId = await resolveAndEnsureUserId(
            ordUserId,
            ordEmail,
            ordName,
            ordPhone
          );

          const ordAmount = ord?.amount || 0;
          const ordItemsPrice = ord?.itemsPrice || ordAmount;
          const ordDeliveryCost = ord?.deliveryCost || 0;
          const ordDeliveryMethod = ord?.deliveryMethod || 'pickup';
          const ordAddress = ord?.address || 'Самовывоз: г. Алматы, Car City 1 ярус Подвал';
          const ordCity = ord?.city || 'Алматы';
          const ordPricingTier = ord?.pricingTier === 'wholesale' ? 'wholesale' : 'retail';
          const ordItems = JSON.stringify(ord?.items || []);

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
              ${ordAmount},
              ${ordItemsPrice},
              ${ordDeliveryCost},
              ${ordDeliveryMethod},
              'online',
              'paid',
              'assembling',
              ${ordName},
              ${ordPhone},
              ${ordEmail},
              ${ordAddress},
              ${ordCity},
              ${ordItems}::jsonb,
              'car_city_podval',
              ${ordPricingTier},
              NOW(),
              NOW()
            )
            ON CONFLICT (id) DO UPDATE SET
              payment_status = 'paid',
              fulfillment_status = CASE 
                WHEN orders.fulfillment_status = 'deleted' THEN 'deleted' 
                ELSE 'assembling' 
              END,
              updated_at = NOW();
          `;
        }
      } catch (neonErr) {
        console.error('[Orders PATCH] Neon order status sync error:', neonErr);
      }
    }

    return NextResponse.json({ success: true, orderId, status });
  } catch (error: any) {
    console.error('Error updating order status:', error);
    return NextResponse.json({ error: error?.message || 'Ошибка обновления статуса' }, { status: 500 });
  }
}
