import { NextResponse } from 'next/server';
import { getAuthenticatedUserFromRequest } from '@/lib/auth-session';
import { getTestPromoConfig, getTestPromoDisclaimer } from '@/lib/promocode';
import { client, isDbConfigured } from '@/db';

export async function POST(request: Request) {
  try {

    const body = await request.json();
    const code = (body?.code || '').trim();
    const cartTotal = Number(body?.cartTotal) || 0;
    const viewer = await getAuthenticatedUserFromRequest(request);
    // Zero-Trust: never trust clientType / userId from request body for promo eligibility.
    const isWholesale = Boolean(viewer?.isWholesale);
    const clientType = isWholesale ? 'wholesale' : 'retail';
    const userEmail = (viewer?.email || (!viewer ? body?.userEmail : '') || '').trim().toLowerCase();
    const userId = viewer?.uid || null;

    if (!code || code.length > 50) {
      return NextResponse.json({ valid: false, error: 'Введите корректный промокод' }, { status: 400 });
    }

    // 1. Check test promo codes
    const testPromo = getTestPromoConfig(code);
    if (testPromo) {
      return NextResponse.json({
        valid: true,
        isTestMode: true,
        targetPrice: testPromo.targetPrice,
        code,
        title: testPromo.title,
        message: `Тестовый промокод «${code}» активирован. Сумма заказа снижена до ${testPromo.targetPrice} ₸`,
        disclaimer: getTestPromoDisclaimer(testPromo.targetPrice),
      });
    }

    // 2. Check production promocodes in Neon PostgreSQL
    if (isDbConfigured() && client) {
      let resolvedEmail = userEmail;
      let resolvedUserId = userId;

      // Auto-resolve user email from DB if client provided userId but email is empty (e.g. during auth initialization)
      if (!resolvedEmail && resolvedUserId) {
        try {
          const u = await client`SELECT email FROM users WHERE id = ${String(resolvedUserId)} LIMIT 1;`;
          if (u && u.length > 0 && u[0].email) {
            resolvedEmail = String(u[0].email).trim().toLowerCase();
          }
        } catch (dbErr) {
          console.warn('[Promocode Validate] User email resolution warning:', dbErr);
        }
      }

      // Auto-resolve user ID from DB if client provided email
      if (resolvedEmail && !resolvedUserId) {
        try {
          const u = await client`SELECT id FROM users WHERE LOWER(email) = ${resolvedEmail} LIMIT 1;`;
          if (u && u.length > 0 && u[0].id) {
            resolvedUserId = String(u[0].id);
          }
        } catch (dbErr) {
          console.warn('[Promocode Validate] User ID resolution warning:', dbErr);
        }
      }

      const rows = await client`
        SELECT 
          id, code, type, value, min_cart_total, max_cart_total, max_discount,
          target_audience, bound_user_id, bound_emails, usage_limit, used_count, is_active
        FROM promocodes
        WHERE LOWER(code) = LOWER(${code})
        LIMIT 1;
      `;

      if (rows && rows.length > 0) {
        const p = rows[0];

        if (!p.is_active) {
          return NextResponse.json({ 
            valid: false, 
            error: `Промокод «${p.code}» деактивирован администрацией.` 
          }, { status: 400 });
        }

        if (p.usage_limit && Number(p.used_count) >= Number(p.usage_limit)) {
          return NextResponse.json({ 
            valid: false, 
            error: `Лимит использований промокода «${p.code}» исчерпан.` 
          }, { status: 400 });
        }

        const minCart = Number(p.min_cart_total) || 0;
        if (minCart > 0 && cartTotal > 0 && cartTotal < minCart) {
          return NextResponse.json({
            valid: false,
            error: `Сумма вашей корзины слишком маленькая (минимум ${minCart.toLocaleString('ru-RU')} тенге). Промокод ${p.code} не применен`,
          }, { status: 400 });
        }

        const maxCart = p.max_cart_total ? Number(p.max_cart_total) : null;
        if (maxCart && maxCart > 0 && cartTotal > maxCart) {
          return NextResponse.json({
            valid: false,
            error: `Сумма вашей корзины слишком большая (до ${maxCart.toLocaleString('ru-RU')} тенге). Промокод ${p.code} не применен`,
          }, { status: 400 });
        }

        // Email binding check: either in bound_emails OR matching bound_user_id
        const boundEmails: string[] = Array.isArray(p.bound_emails) 
          ? p.bound_emails.map((e: any) => String(e).toLowerCase().trim()) 
          : [];

        const hasEmailBinding = boundEmails.length > 0;
        const hasUserBinding = Boolean(p.bound_user_id);

        if (hasEmailBinding || hasUserBinding) {
          if (!resolvedEmail && !resolvedUserId) {
            return NextResponse.json({
              valid: false,
              error: 'Такой промокод не существует',
            }, { status: 404 });
          }

          const emailMatches = Boolean(resolvedEmail && boundEmails.includes(resolvedEmail));
          const idMatches = Boolean(resolvedUserId && p.bound_user_id && String(p.bound_user_id) === String(resolvedUserId));

          if (!emailMatches && !idMatches) {
            return NextResponse.json({
              valid: false,
              error: 'Такой промокод не существует',
            }, { status: 404 });
          }
        }

        // Target audience check (retail promos cannot stack on wholesale; wholesale promos require verified wholesale)
        if (p.target_audience === 'wholesale' && clientType !== 'wholesale') {
          return NextResponse.json({
            valid: false,
            error: 'Промокод только для оптовых клиентов',
          });
        }
        if (p.target_audience === 'retail' && clientType === 'wholesale') {
          return NextResponse.json({
            valid: false,
            error: 'Розничный промокод не суммируется с оптовой ценой',
          });
        }

        const numVal = Number(p.value);
        const maxDisc = p.max_discount ? Number(p.max_discount) : null;
        let discountAmount = 0;

        if (p.type === 'percent') {
          discountAmount = Math.round((cartTotal * numVal) / 100);
          if (maxDisc && discountAmount > maxDisc) {
            discountAmount = maxDisc;
          }
        } else {
          discountAmount = Math.min(cartTotal, numVal);
        }

        const successMessage = p.type === 'percent'
          ? `Промокод ${p.code} применен. Активирована ${numVal}% скидка`
          : `Промокод ${p.code} применен. Активирована ${numVal.toLocaleString('ru-RU')} тенге скидка`;

        return NextResponse.json({
          valid: true,
          code: p.code,
          type: p.type,
          value: numVal,
          discountAmount,
          minCartTotal: minCart,
          maxCartTotal: maxCart,
          maxDiscount: maxDisc,
          message: successMessage,
          title: successMessage,
        });
      }
    }

    return NextResponse.json({
      valid: false,
      error: `Промокод «${code}» не найден или срок его действия истёк.`
    }, { status: 400 });
  } catch (error: any) {
    console.error('Error validating promocode:', error);
    return NextResponse.json({ valid: false, error: 'Ошибка при проверке промокода' }, { status: 500 });
  }
}
