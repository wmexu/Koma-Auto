import { NextResponse } from 'next/server';
import { client, isDbConfigured } from '@/db';
import { logAuditEvent } from '@/lib/audit';
import { verifyStaffSession } from '@/lib/admin-auth';
import { getOrderPickupCode } from '@/lib/pickup-code';
import { db } from '@/lib/firebase';
import { doc, updateDoc } from 'firebase/firestore';
import { notifyMoySkladOrderPaid } from '@/lib/moysklad-order';

export async function GET(request: Request) {
  try {
    // 1. Strict Server-Side Authorization: Courier, Cashier, Manager, or Director
    const auth = await verifyStaffSession(request, ['courier', 'cashier', 'manager', 'director']);
    if (!auth.authorized || !auth.user) {
      return NextResponse.json({ error: auth.error }, { status: auth.status });
    }

    const { searchParams } = new URL(request.url);
    const orderId = searchParams.get('orderId');
    const q = (searchParams.get('q') || '').trim();
    const period = searchParams.get('period') || '30'; // 30, 60, 360, all, custom
    const startDate = searchParams.get('startDate');
    const endDate = searchParams.get('endDate');
    const status = searchParams.get('status');
    const includeDeleted = searchParams.get('includeDeleted') === 'true';

    if (!isDbConfigured() || !client) {
      return NextResponse.json({ error: 'База данных недоступна' }, { status: 503 });
    }

    // Auto-cancel expired pending orders (>20 minutes without payment) so they never hang in "Ожидает оплаты"
    try {
      await client`
        UPDATE orders
        SET 
          payment_status = 'declined',
          fulfillment_status = 'cancelled',
          cancel_reason = 'Истекло время ожидания оплаты (20 минут)',
          updated_at = NOW()
        WHERE 
          payment_status = 'pending'
          AND (payment_method != 'kaspi_pay' OR payment_method IS NULL)
          AND fulfillment_status NOT IN ('cancelled', 'completed', 'deleted')
          AND created_at < NOW() - INTERVAL '20 minutes';
      `;
    } catch (expErr) {
      console.warn('[AdminOrders] Error expiring pending orders:', expErr);
    }

    // Direct single order lookup for CRM Order Details page
    if (orderId) {
      const rows = await client`
        SELECT 
          id, invoice_id, user_id, amount, items_price, delivery_cost,
          delivery_method, payment_method, payment_status, fulfillment_status,
          assigned_courier_id, customer_name, customer_phone, customer_email,
          kaspi_phone, delivery_address, city, items, warehouse_id,
          completed_at, created_at, updated_at
        FROM orders
        WHERE id = ${orderId} OR invoice_id = ${orderId}
        LIMIT 1;
      `;

      if (!rows || rows.length === 0) {
        return NextResponse.json({ error: 'Заказ не найден' }, { status: 404 });
      }

      const ord = rows[0];
      if (auth.user.role === 'courier' && ord.assigned_courier_id !== auth.user.id) {
        return NextResponse.json({ error: 'Доступ к чужому заказу ограничен' }, { status: 403 });
      }

      return NextResponse.json({
        success: true,
        order: {
          ...ord,
          pickup_code: getOrderPickupCode(ord.id, ord.pickup_code || null),
        },
      });
    }

    // Global order search by query (searches all orders across all time, including deleted)
    if (q) {
      const cleanQ = `%${q}%`;
      let searchResults: any[] = [];
      if (auth.user.role === 'courier') {
        searchResults = await client`
          SELECT 
            id, invoice_id, user_id, amount, items_price, delivery_cost,
            delivery_method, payment_method, payment_status, fulfillment_status,
            assigned_courier_id, customer_name, customer_phone, customer_email,
            kaspi_phone, delivery_address, city, items, warehouse_id,
            completed_at, created_at, updated_at
          FROM orders
          WHERE assigned_courier_id = ${auth.user.id}
            AND (
              id::text ILIKE ${cleanQ}
              OR invoice_id::text ILIKE ${cleanQ}
              OR customer_name ILIKE ${cleanQ}
              OR customer_phone ILIKE ${cleanQ}
              OR customer_email ILIKE ${cleanQ}
            )
          ORDER BY created_at DESC
          LIMIT 100;
        `;
      } else {
        searchResults = await client`
          SELECT 
            id, invoice_id, user_id, amount, items_price, delivery_cost,
            delivery_method, payment_method, payment_status, fulfillment_status,
            assigned_courier_id, customer_name, customer_phone, customer_email,
            kaspi_phone, delivery_address, city, items, warehouse_id,
            completed_at, created_at, updated_at
          FROM orders
          WHERE (
            id::text ILIKE ${cleanQ}
            OR invoice_id::text ILIKE ${cleanQ}
            OR customer_name ILIKE ${cleanQ}
            OR customer_phone ILIKE ${cleanQ}
            OR customer_email ILIKE ${cleanQ}
          )
          ORDER BY created_at DESC
          LIMIT 100;
        `;
      }

      const sanitizedOrders = searchResults.map((order: any) => ({
        ...order,
        pickup_code: getOrderPickupCode(order.id, order.pickup_code || null),
      }));

      return NextResponse.json({ success: true, count: sanitizedOrders.length, orders: sanitizedOrders });
    }

    let intervalDays = 30;
    if (period === '60') intervalDays = 60;
    if (period === '360') intervalDays = 360;
    const isAllTime = period === 'all';

    let ordersList: any[] = [];

    // Courier can ONLY EVER see their own assigned orders (enforced by server from authenticated user.id)
    if (auth.user.role === 'courier') {
      ordersList = await client`
        SELECT 
          id, invoice_id, user_id, amount, items_price, delivery_cost,
          delivery_method, payment_method, payment_status, fulfillment_status,
          assigned_courier_id, customer_name, customer_phone, customer_email,
          kaspi_phone, delivery_address, city, items, warehouse_id,
          completed_at, created_at, updated_at
        FROM orders
        WHERE assigned_courier_id = ${auth.user.id} AND fulfillment_status != 'deleted'
        ORDER BY created_at DESC;
      `;
    } else {
      // Manager / Director sees all orders with period filter
      if (status === 'deleted') {
        ordersList = await client`
          SELECT 
            id, invoice_id, user_id, amount, items_price, delivery_cost,
            delivery_method, payment_method, payment_status, fulfillment_status,
            assigned_courier_id, customer_name, customer_phone, customer_email,
            kaspi_phone, delivery_address, city, items, warehouse_id,
            completed_at, created_at, updated_at
          FROM orders
          WHERE fulfillment_status = 'deleted'
          ORDER BY updated_at DESC;
        `;
      } else if (isAllTime) {
        if (includeDeleted) {
          ordersList = await client`
            SELECT 
              id, invoice_id, user_id, amount, items_price, delivery_cost,
              delivery_method, payment_method, payment_status, fulfillment_status,
              assigned_courier_id, customer_name, customer_phone, customer_email,
              kaspi_phone, delivery_address, city, items, warehouse_id,
              completed_at, created_at, updated_at
            FROM orders
            ORDER BY created_at DESC;
          `;
        } else {
          ordersList = await client`
            SELECT 
              id, invoice_id, user_id, amount, items_price, delivery_cost,
              delivery_method, payment_method, payment_status, fulfillment_status,
              assigned_courier_id, customer_name, customer_phone, customer_email,
              kaspi_phone, delivery_address, city, items, warehouse_id,
              completed_at, created_at, updated_at
            FROM orders
            WHERE fulfillment_status != 'deleted'
            ORDER BY created_at DESC;
          `;
        }
      } else if (startDate) {
        const startIso = new Date(startDate).toISOString();
        const endIso = endDate ? new Date(endDate).toISOString() : new Date().toISOString();
        if (includeDeleted) {
          ordersList = await client`
            SELECT 
              id, invoice_id, user_id, amount, items_price, delivery_cost,
              delivery_method, payment_method, payment_status, fulfillment_status,
              assigned_courier_id, customer_name, customer_phone, customer_email,
              kaspi_phone, delivery_address, city, items, warehouse_id,
              completed_at, created_at, updated_at
            FROM orders
            WHERE created_at >= ${startIso}::timestamptz AND created_at <= ${endIso}::timestamptz
            ORDER BY created_at DESC;
          `;
        } else {
          ordersList = await client`
            SELECT 
              id, invoice_id, user_id, amount, items_price, delivery_cost,
              delivery_method, payment_method, payment_status, fulfillment_status,
              assigned_courier_id, customer_name, customer_phone, customer_email,
              kaspi_phone, delivery_address, city, items, warehouse_id,
              completed_at, created_at, updated_at
            FROM orders
            WHERE created_at >= ${startIso}::timestamptz AND created_at <= ${endIso}::timestamptz
              AND fulfillment_status != 'deleted'
            ORDER BY created_at DESC;
          `;
        }
      } else {
        if (includeDeleted) {
          ordersList = await client`
            SELECT 
              id, invoice_id, user_id, amount, items_price, delivery_cost,
              delivery_method, payment_method, payment_status, fulfillment_status,
              assigned_courier_id, customer_name, customer_phone, customer_email,
              kaspi_phone, delivery_address, city, items, warehouse_id,
              completed_at, created_at, updated_at
            FROM orders
            WHERE created_at >= NOW() - (${intervalDays} || ' days')::INTERVAL
            ORDER BY created_at DESC;
          `;
        } else {
          ordersList = await client`
            SELECT 
              id, invoice_id, user_id, amount, items_price, delivery_cost,
              delivery_method, payment_method, payment_status, fulfillment_status,
              assigned_courier_id, customer_name, customer_phone, customer_email,
              kaspi_phone, delivery_address, city, items, warehouse_id,
              completed_at, created_at, updated_at
            FROM orders
            WHERE created_at >= NOW() - (${intervalDays} || ' days')::INTERVAL
              AND fulfillment_status != 'deleted'
            ORDER BY created_at DESC;
          `;
        }
      }
    }

    // Filter by specific status if requested and not 'deleted' (already handled above)
    if (status && status !== 'all' && status !== 'deleted') {
      ordersList = ordersList.filter(o => o.fulfillment_status === status);
    }

    // Attach deterministic pickup code for authorized staff
    const sanitizedOrders = ordersList.map((order: any) => ({
      ...order,
      pickup_code: getOrderPickupCode(order.id, order.pickup_code || null),
    }));

    return NextResponse.json({ success: true, count: sanitizedOrders.length, orders: sanitizedOrders });
  } catch (error: any) {
    console.error('[AdminOrders Error]:', error);
    return NextResponse.json({ error: error?.message || 'Ошибка загрузки заказов' }, { status: 500 });
  }
}

export async function PATCH(request: Request) {
  try {
    const body = await request.json();
    const { action, orderId, courierId, courierName, status, staffUserId } = body;

    // Strict Server-Side Authorization: Cashiers, Managers, and Directors can reassign or modify orders
    const auth = await verifyStaffSession(request, ['cashier', 'manager', 'director'], staffUserId);
    if (!auth.authorized || !auth.user) {
      return NextResponse.json({ error: auth.error || 'Unauthorized' }, { status: auth.status || 401 });
    }

    if (!orderId || !action) {
      return NextResponse.json({ error: 'Некорректные параметры' }, { status: 400 });
    }

    if (!isDbConfigured() || !client) {
      return NextResponse.json({ error: 'База данных недоступна' }, { status: 503 });
    }

    if (action === 'set_kaspi_status') {
      if (status === 'invoiced' || status === 'invoice_sent') {
        await client`
          UPDATE orders
          SET 
            payment_status = 'invoiced',
            updated_at = NOW()
          WHERE id = ${String(orderId)};
        `;

        try {
          const orderRef = doc(db, 'orders', String(orderId));
          await updateDoc(orderRef, {
            paymentStatus: 'invoiced',
            kaspiStatus: 'invoiced',
            customStatusText: 'Счёт выставлен в приложении Kaspi. Заказ ожидает оплаты',
            updatedAt: new Date().toISOString(),
          });
        } catch (fsErr) {
          console.warn('[AdminOrders] Firestore kaspi invoiced sync warning:', fsErr);
        }

        logAuditEvent({
          userId: auth.user.id,
          action: 'ORDER_STATUS_CHANGED',
          entityType: 'order',
          entityId: String(orderId),
          details: { action: 'KASPI_STATUS_CHANGED', paymentStatus: 'invoiced' },
        });

        return NextResponse.json({
          success: true,
          message: 'Статус Kaspi Pay обновлен: Счет выставлен',
        });
      }

      if (status === 'pending') {
        await client`
          UPDATE orders
          SET 
            payment_status = 'pending',
            updated_at = NOW()
          WHERE id = ${String(orderId)};
        `;

        try {
          const orderRef = doc(db, 'orders', String(orderId));
          await updateDoc(orderRef, {
            paymentStatus: 'pending',
            kaspiStatus: 'pending',
            customStatusText: 'Ожидает выставления счета в Kaspi',
            updatedAt: new Date().toISOString(),
          });
        } catch (fsErr) {
          console.warn('[AdminOrders] Firestore kaspi pending sync warning:', fsErr);
        }

        logAuditEvent({
          userId: auth.user.id,
          action: 'ORDER_STATUS_CHANGED',
          entityType: 'order',
          entityId: String(orderId),
          details: { action: 'KASPI_STATUS_CHANGED', paymentStatus: 'pending' },
        });

        return NextResponse.json({
          success: true,
          message: 'Статус Kaspi Pay возвращен: Ожидает выставления',
        });
      }
      // If status === 'paid', falls through to confirm_kaspi_payment below
    }

    if (action === 'confirm_kaspi_payment' || action === 'confirm_payment' || (action === 'set_kaspi_status' && status === 'paid')) {
      await client`
        UPDATE orders
        SET 
          payment_status = 'paid',
          fulfillment_status = CASE 
            WHEN fulfillment_status = 'deleted' THEN 'deleted'
            WHEN fulfillment_status = 'cancelled' THEN 'assembling'
            ELSE fulfillment_status
          END,
          updated_at = NOW()
        WHERE id = ${String(orderId)};
      `;

      // Sync Firestore so client immediately sees "Оплачен" / "На складе"
      try {
        const orderRef = doc(db, 'orders', String(orderId));
        await updateDoc(orderRef, {
          status: 'paid',
          paymentStatus: 'paid',
          customStatusText: 'На складе',
          updatedAt: new Date().toISOString(),
        });
      } catch (fsErr) {
        console.warn('[AdminOrders] Firestore confirm payment sync warning:', fsErr);
      }

      // Sync MoySklad: change state to "Подтвержден" and update description
      try {
        const targetOrderRows = await client`SELECT * FROM orders WHERE id = ${String(orderId)} LIMIT 1;`;
        if (targetOrderRows && targetOrderRows.length > 0) {
          const ord = targetOrderRows[0];
          await notifyMoySkladOrderPaid({
            id: ord.id,
            invoiceId: ord.invoice_id || ord.id,
            amount: Number(ord.amount),
            itemsPrice: Number(ord.items_price),
            deliveryCost: Number(ord.delivery_cost),
            pricingTier: ord.pricing_tier === 'wholesale' ? 'wholesale' : 'retail',
            deliveryMethod: ord.delivery_method,
            paymentMethod: ord.payment_method,
            status: 'paid',
            customer: {
              name: ord.customer_name,
              phone: ord.customer_phone,
              email: ord.customer_email,
            },
            address: ord.delivery_address,
            city: ord.city,
            kaspiPhone: ord.kaspi_phone,
            items: ord.items,
            createdAt: ord.created_at,
          } as any);
        }
      } catch (msErr) {
        console.warn('[AdminOrders] MoySklad paid sync warning:', msErr);
      }

      logAuditEvent({
        userId: auth.user.id,
        action: 'ORDER_STATUS_CHANGED',
        entityType: 'order',
        entityId: String(orderId),
        details: { action: 'KASPI_PAYMENT_CONFIRMED', paymentStatus: 'paid' },
      });

      return NextResponse.json({
        success: true,
        message: 'Оплата Kaspi Pay успешно подтверждена. Статус в МойСклад обновлен на «Подтвержден»!',
      });
    }

    if (action === 'unassign_courier' || (action === 'assign_courier' && !courierId)) {
      await client`
        UPDATE orders
        SET 
          assigned_courier_id = NULL,
          fulfillment_status = CASE 
            WHEN fulfillment_status = 'out_for_delivery' THEN 'assembling'
            ELSE fulfillment_status
          END,
          updated_at = NOW()
        WHERE id = ${String(orderId)};
      `;

      try {
        const orderRef = doc(db, 'orders', String(orderId));
        await updateDoc(orderRef, {
          assignedCourierId: null,
          assignedCourierName: null,
          fulfillmentStatus: 'assembling',
          updatedAt: new Date().toISOString(),
        });
      } catch (fsErr) {
        console.warn('[AdminOrders] Firestore unassign courier sync warning:', fsErr);
      }

      logAuditEvent({
        userId: auth.user.id,
        action: 'ORDER_UNASSIGNED',
        entityType: 'order',
        entityId: String(orderId),
        details: { previousCourierId: courierId || null },
      });

      return NextResponse.json({ success: true, message: 'Курьер успешно снят с заказа' });
    }

    if (action === 'assign_courier') {
      if (!courierId) {
        return NextResponse.json({ error: 'Выберите курьера' }, { status: 400 });
      }

      await client`
        UPDATE orders
        SET 
          assigned_courier_id = ${courierId},
          fulfillment_status = CASE 
            WHEN fulfillment_status = 'assembling' THEN 'out_for_delivery'
            ELSE fulfillment_status
          END,
          updated_at = NOW()
        WHERE id = ${String(orderId)};
      `;

      try {
        const orderRef = doc(db, 'orders', String(orderId));
        await updateDoc(orderRef, {
          assignedCourierId: courierId,
          assignedCourierName: courierName || null,
          fulfillmentStatus: 'out_for_delivery',
          updatedAt: new Date().toISOString(),
        });
      } catch (fsErr) {
        console.warn('[AdminOrders] Firestore assign courier sync warning:', fsErr);
      }

      logAuditEvent({
        userId: auth.user.id,
        action: 'ORDER_ASSIGNED',
        entityType: 'order',
        entityId: String(orderId),
        details: { courierId, courierName },
      });

      return NextResponse.json({ success: true, message: `Заказ успешно передан курьеру ${courierName || ''}` });
    }

    if (action === 'cancel_order') {
      const reason = body.reason || 'Отменен менеджером';

      await client`
        UPDATE orders
        SET 
          fulfillment_status = 'cancelled',
          payment_status = CASE 
            WHEN payment_status = 'pending' THEN 'cancelled'
            ELSE payment_status
          END,
          updated_at = NOW()
        WHERE id = ${String(orderId)};
      `;

      // Sync Firestore so client immediately sees "Отменен менеджером"
      try {
        const orderRef = doc(db, 'orders', String(orderId));
        await updateDoc(orderRef, {
          status: 'declined',
          fulfillmentStatus: 'cancelled',
          cancelledBy: 'staff',
          cancelledAt: new Date().toISOString(),
          cancellationReason: reason,
          customStatusText: 'Отменен менеджером',
        });
      } catch (fsErr) {
        console.warn('[AdminOrders] Firestore cancel sync warning:', fsErr);
      }

      logAuditEvent({
        userId: auth.user.id,
        action: 'ORDER_STATUS_CHANGED',
        entityType: 'order',
        entityId: String(orderId),
        details: { action: 'ORDER_CANCELLED_BY_STAFF', reason },
      });

      return NextResponse.json({
        success: true,
        message: 'Заказ успешно отклонен менеджером',
      });
    }

    if (action === 'archive_order') {
      await client`
        UPDATE orders
        SET 
          fulfillment_status = 'completed',
          updated_at = NOW()
        WHERE id = ${String(orderId)};
      `;

      try {
        const orderRef = doc(db, 'orders', String(orderId));
        await updateDoc(orderRef, {
          fulfillmentStatus: 'completed',
          customStatusText: 'Выдан',
        });
      } catch (fsErr) {
        console.warn('[AdminOrders] Firestore archive sync warning:', fsErr);
      }

      logAuditEvent({
        userId: auth.user.id,
        action: 'ORDER_STATUS_CHANGED',
        entityType: 'order',
        entityId: String(orderId),
        details: { action: 'ORDER_ARCHIVED' },
      });

      return NextResponse.json({
        success: true,
        message: 'Заказ перемещен в архив',
      });
    }

    if (action === 'restore_to_active') {
      await client`
        UPDATE orders
        SET 
          fulfillment_status = 'assembling',
          updated_at = NOW()
        WHERE id = ${String(orderId)};
      `;

      try {
        const orderRef = doc(db, 'orders', String(orderId));
        await updateDoc(orderRef, {
          fulfillmentStatus: 'assembling',
          customStatusText: 'На складе',
        });
      } catch (fsErr) {
        console.warn('[AdminOrders] Firestore restore sync warning:', fsErr);
      }

      logAuditEvent({
        userId: auth.user.id,
        action: 'ORDER_STATUS_CHANGED',
        entityType: 'order',
        entityId: String(orderId),
        details: { action: 'ORDER_RESTORED_TO_ACTIVE' },
      });

      return NextResponse.json({
        success: true,
        message: 'Заказ успешно возвращен в активные заказы',
      });
    }

    if (action === 'move_to_deleted') {
      await client`
        UPDATE orders
        SET 
          fulfillment_status = 'deleted',
          payment_status = CASE 
            WHEN payment_status = 'paid' THEN 'paid'
            ELSE 'declined'
          END,
          updated_at = NOW()
        WHERE id = ${String(orderId)};
      `;

      try {
        const orderRef = doc(db, 'orders', String(orderId));
        await updateDoc(orderRef, {
          status: 'declined',
          fulfillmentStatus: 'cancelled',
          cancelledBy: 'staff',
          cancelledAt: new Date().toISOString(),
          cancellationReason: 'Отменен и удален менеджером',
          customStatusText: 'Отменен менеджером',
        });
      } catch (fsErr) {
        console.warn('[AdminOrders] Firestore delete sync warning:', fsErr);
      }

      logAuditEvent({
        userId: auth.user.id,
        action: 'ORDER_STATUS_CHANGED',
        entityType: 'order',
        entityId: String(orderId),
        details: { action: 'ORDER_MOVED_TO_DELETED' },
      });

      return NextResponse.json({
        success: true,
        message: 'Заказ перемещен в удаленные и отменен у пользователя',
      });
    }

    if (action === 'change_status' || action === 'change_fulfillment_status') {
      if (!status) {
        return NextResponse.json({ error: 'Укажите новый статус' }, { status: 400 });
      }

      // Normalize status aliases
      let normalizedStatus = status;
      if (normalizedStatus === 'ready') normalizedStatus = 'ready_for_pickup';
      if (normalizedStatus === 'in_assembly') normalizedStatus = 'assembling';
      if (normalizedStatus === 'packing') normalizedStatus = 'packaging';

      const validStatuses = [
        'assembling',
        'packaging',
        'ready_for_pickup',
        'out_for_delivery',
        'delivered',
        'completed',
        'cancelled',
      ];
      if (!validStatuses.includes(normalizedStatus)) {
        return NextResponse.json({ error: 'Недопустимый статус заказа' }, { status: 400 });
      }

      const statusLabels: Record<string, string> = {
        assembling: 'На складе',
        packaging: 'Упаковывается',
        ready_for_pickup: 'Готов к получению',
        out_for_delivery: 'Передан в доставку',
        delivered: 'Доставлен по адресу',
        completed: 'Выдан',
        cancelled: 'Отменен менеджером',
      };
      const customStatusText = statusLabels[normalizedStatus] || normalizedStatus;

      await client`
        UPDATE orders
        SET 
          fulfillment_status = ${normalizedStatus},
          updated_at = NOW()
        WHERE id = ${String(orderId)};
      `;

      try {
        const orderRef = doc(db, 'orders', String(orderId));
        await updateDoc(orderRef, {
          fulfillmentStatus: normalizedStatus,
          customStatusText,
          updatedAt: new Date().toISOString(),
        });
      } catch (fsErr) {
        console.warn('[AdminOrders] Firestore status sync notice:', fsErr);
      }

      logAuditEvent({
        userId: auth.user.id,
        action: 'ORDER_STATUS_CHANGED',
        entityType: 'order',
        entityId: String(orderId),
        details: { newStatus: normalizedStatus, customStatusText },
      });

      return NextResponse.json({ success: true, message: `Статус заказа изменен на "${customStatusText}"` });
    }

    return NextResponse.json({ error: 'Неизвестное действие' }, { status: 400 });
  } catch (error: any) {
    console.error('[AdminOrders PATCH Error]:', error);
    return NextResponse.json({ error: error?.message || 'Ошибка обновления заказа' }, { status: 500 });
  }
}
