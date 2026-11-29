import { NextResponse } from 'next/server';
import { revalidatePath } from 'next/cache';
import { getSystemSetting, setSystemSetting } from '@/lib/system-settings';
import { logAuditEvent } from '@/lib/audit';
import { verifyStaffSession } from '@/lib/admin-auth';
import { client } from '@/db';

export async function GET() {
  try {
    const [killSwitch, wholesalePricesEnabled, stockBonusEnabled, warehouse] = await Promise.all([
      getSystemSetting<boolean>('kill_switch_active', false),
      getSystemSetting<boolean>('wholesale_prices_enabled', false),
      getSystemSetting<boolean>('stock_bonus_enabled', false),
      getSystemSetting('active_warehouse', {
        store_ids: ['4240a87a-4ea5-11f1-0a80-1b5c0008497a'],
        name: 'Car City 1 ярус Подвал',
      }),
    ]);

    return NextResponse.json({
      success: true,
      settings: {
        killSwitchActive: killSwitch === true,
        wholesalePricesEnabled: wholesalePricesEnabled === true,
        stockBonusEnabled: stockBonusEnabled === true,
        activeWarehouse: warehouse,
      },
    });
  } catch (error: any) {
    console.error('[AdminSettings GET Error]:', error);
    return NextResponse.json({ error: error?.message || 'Ошибка загрузки настроек' }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const { key, value, staffUserId } = body;

    // Strict Server-Side Authorization: Only Director can modify system settings
    const auth = await verifyStaffSession(request, ['director'], staffUserId);
    if (!auth.authorized) {
      return NextResponse.json({ error: auth.error }, { status: auth.status });
    }

    if (!key || value === undefined) {
      return NextResponse.json({ error: 'Не указан ключ или значение' }, { status: 400 });
    }

    if (!['kill_switch_active', 'wholesale_prices_enabled', 'stock_bonus_enabled', 'active_warehouse'].includes(key)) {
      return NextResponse.json({ error: 'Недопустимый параметр настройки' }, { status: 400 });
    }

    const sanitizedValue =
      key === 'kill_switch_active' || key === 'wholesale_prices_enabled' || key === 'stock_bonus_enabled'
        ? value === true || value === 'true'
        : value;

    const actorId = auth.user?.id || staffUserId || undefined;
    const success = await setSystemSetting(key, sanitizedValue, actorId);
    if (!success) {
      return NextResponse.json({ error: 'Не удалось сохранить настройку в базе данных' }, { status: 500 });
    }

    if (key === 'kill_switch_active') {
      logAuditEvent({
        userId: actorId || null,
        action: 'KILL_SWITCH_TOGGLED',
        entityType: 'system',
        details: { killSwitchActive: sanitizedValue },
      });
    } else if (key === 'wholesale_prices_enabled') {
      logAuditEvent({
        userId: actorId || null,
        action: 'WHOLESALE_PRICES_TOGGLED',
        entityType: 'system',
        details: { wholesalePricesEnabled: sanitizedValue },
      });
      try {
        revalidatePath('/');
        revalidatePath('/catalog');
        revalidatePath('/cart');
        revalidatePath('/checkout');
      } catch {}
    } else if (key === 'stock_bonus_enabled') {
      logAuditEvent({
        userId: actorId || null,
        action: 'STOCK_BONUS_TOGGLED',
        entityType: 'system',
        details: { stockBonusEnabled: sanitizedValue },
      });
      try {
        revalidatePath('/');
        revalidatePath('/catalog');
        revalidatePath('/cart');
        revalidatePath('/product/[id]', 'page');
      } catch {}
    } else if (key === 'active_warehouse') {
      logAuditEvent({
        userId: staffUserId || null,
        action: 'WAREHOUSE_CHANGED',
        entityType: 'system',
        details: { activeWarehouse: value },
      });

      try {
        const sql = client;
        if (sql) {
          const storeIds: string[] = Array.isArray(value?.store_ids)
            ? value.store_ids
            : value?.id === 'all_warehouses' || value?.name === 'Все склады'
            ? [
                '4240a87a-4ea5-11f1-0a80-1b5c0008497a',
                '1fa24dca-7a9a-11f1-0a80-136c0004b13a',
                '80a4ab92-914b-11f1-0a80-00580016cddc',
                'eabd6cc4-896e-11f1-0a80-06a40027eb6a',
                '790b52f2-4aa7-11f1-0a80-1ac70019f4b1',
                'ff2b1657-4ea4-11f1-0a80-134100085ef2',
                '1c1ad4e3-4ea5-11f1-0a80-0df00008db2b',
              ]
            : ['4240a87a-4ea5-11f1-0a80-1b5c0008497a'];

          const podvalId = '4240a87a-4ea5-11f1-0a80-1b5c0008497a';
          const isAll = storeIds.length >= 7;
          const isOnlyPodval = storeIds.length === 1 && storeIds[0] === podvalId;

          if (isAll) {
            await sql`
              UPDATE my_sklad_products
              SET 
                stock_quantity = stock_total,
                in_stock = (stock_total > 0),
                in_stock_total = (stock_total > 0),
                updated_at = NOW();
            `;
          } else if (isOnlyPodval) {
            await sql`
              UPDATE my_sklad_products
              SET 
                stock_quantity = stock_podval,
                in_stock = (stock_podval > 0),
                in_stock_podval = (stock_podval > 0),
                updated_at = NOW();
            `;
          } else if (storeIds.length > 0) {
            const sumParts = storeIds
              .map((sid) => `COALESCE((stocks_by_store->>'${sid}')::int, 0)`)
              .join(' + ');

            await sql.unsafe(`
              UPDATE my_sklad_products
              SET 
                stock_quantity = (${sumParts}),
                in_stock = (${sumParts}) > 0,
                updated_at = NOW();
            `);
          } else {
            await sql`
              UPDATE my_sklad_products
              SET 
                stock_quantity = 0,
                in_stock = false,
                updated_at = NOW();
            `;
          }
        }
      } catch (sqlErr) {
        console.warn('[AdminSettings] Failed to update my_sklad_products active stock on warehouse switch:', sqlErr);
      }
    }

    if (!success) {
      return NextResponse.json({ error: 'Ошибка сохранения настроек' }, { status: 500 });
    }

    return NextResponse.json({ success: true, message: 'Настройки успешно обновлены' });
  } catch (error: any) {
    console.error('[AdminSettings POST Error]:', error);
    return NextResponse.json({ error: error?.message || 'Ошибка сохранения настроек' }, { status: 500 });
  }
}
