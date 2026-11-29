import { NextResponse } from 'next/server';
import { client, isDbConfigured } from '@/db';
import { logAuditEvent } from '@/lib/audit';
import { verifyStaffSession } from '@/lib/admin-auth';
import { deleteFirebaseUser, getFirebaseUserByEmail } from '@/lib/firebaseAdmin';

export async function GET(request: Request) {
  try {
    // 1. Strict Server-Side Authorization: Director and Manager can list users
    const auth = await verifyStaffSession(request, ['director', 'manager']);
    if (!auth.authorized) {
      return NextResponse.json({ error: auth.error }, { status: auth.status });
    }

    const { searchParams } = new URL(request.url);
    const audience = searchParams.get('audience') || 'all'; // all, retail, wholesale, courier, manager, director
    const q = (searchParams.get('q') || '').trim().toLowerCase();

    if (!isDbConfigured() || !client) {
      return NextResponse.json({ error: 'База данных недоступна' }, { status: 503 });
    }

    // Auto backfill: ensure any customer from orders who does not yet have a record is populated
    try {
      await client`
        INSERT INTO users (id, email, full_name, phone, role, is_blocked, failed_code_attempts, created_at, updated_at)
        SELECT DISTINCT ON (LOWER(o.customer_email))
          COALESCE(o.user_id, 'cust_' || SUBSTRING(MD5(LOWER(o.customer_email)), 1, 20)),
          LOWER(o.customer_email),
          o.customer_name,
          o.customer_phone,
          'customer',
          false,
          0,
          o.created_at,
          NOW()
        FROM orders o
        WHERE o.customer_email IS NOT NULL 
          AND o.customer_email != ''
          AND NOT EXISTS (
            SELECT 1 FROM users u WHERE LOWER(u.email) = LOWER(o.customer_email) OR (o.user_id IS NOT NULL AND u.id = o.user_id)
          );
      `;
    } catch (backfillErr) {
      console.warn('[AdminUsers] Auto backfill notice:', backfillErr);
    }

    let usersList: any[] = await client`
      SELECT 
        u.id, u.email, u.full_name, u.phone, u.role, u.is_blocked, u.created_at,
        COUNT(o.id)::int as orders_count
      FROM users u
      LEFT JOIN orders o ON o.user_id = u.id
      GROUP BY u.id, u.email, u.full_name, u.phone, u.role, u.is_blocked, u.created_at
      ORDER BY u.created_at DESC;
    `;

    // Filter by audience: all, retail, wholesale, courier, manager, director
    if (audience === 'retail') {
      usersList = usersList.filter(u => u.role === 'customer');
    } else if (audience === 'wholesale') {
      usersList = usersList.filter(u => u.role === 'wholesale');
    } else if (audience === 'courier') {
      usersList = usersList.filter(u => u.role === 'courier');
    } else if (audience === 'manager') {
      usersList = usersList.filter(u => u.role === 'manager');
    } else if (audience === 'director') {
      usersList = usersList.filter(u => u.role === 'director');
    }

    // Filter by search query
    if (q) {
      usersList = usersList.filter(u => 
        (u.email && u.email.toLowerCase().includes(q)) ||
        (u.full_name && u.full_name.toLowerCase().includes(q)) ||
        (u.phone && u.phone.includes(q))
      );
    }

    return NextResponse.json({ success: true, count: usersList.length, users: usersList });
  } catch (error: any) {
    console.error('[AdminUsers Error]:', error);
    return NextResponse.json({ error: error?.message || 'Ошибка загрузки пользователей' }, { status: 500 });
  }
}

export async function PATCH(request: Request) {
  try {
    const body = await request.json();
    const { targetUserId, newRole, staffUserId } = body;

    // Strict Server-Side Authorization: Director and Manager can change user roles (with permission boundaries)
    const auth = await verifyStaffSession(request, ['director', 'manager'], staffUserId);
    if (!auth.authorized) {
      return NextResponse.json({ error: auth.error }, { status: auth.status });
    }

    if (!targetUserId || !newRole) {
      return NextResponse.json({ error: 'Не указан пользователь или новая роль' }, { status: 400 });
    }

    if (!['customer', 'wholesale', 'courier', 'cashier', 'manager', 'director'].includes(newRole)) {
      return NextResponse.json({ error: 'Недопустимая роль' }, { status: 400 });
    }

    // Role boundaries: Manager can only assign customer, wholesale, courier
    if (auth.user?.role === 'manager') {
      if (!['customer', 'wholesale', 'courier'].includes(newRole)) {
        return NextResponse.json({ 
          error: 'Запрещено: менеджер может назначать только роли: Розничный, Оптовый, Курьер' 
        }, { status: 403 });
      }
    }

    if (!isDbConfigured() || !client) {
      return NextResponse.json({ error: 'База данных недоступна' }, { status: 503 });
    }

    // Find the target user in the database by id or email
    const targetRows = await client`
      SELECT id, email, full_name, role FROM users
      WHERE id = ${String(targetUserId)} 
         OR (email IS NOT NULL AND LOWER(email) = LOWER(${String(targetUserId)}))
      LIMIT 1;
    `;

    if (!targetRows || targetRows.length === 0) {
      return NextResponse.json({ error: 'Пользователь не найден в базе данных' }, { status: 404 });
    }

    const target = targetRows[0];
    const isProtectedDirector = 
      target.id === 'ohwKkhkKHmdaI5CkbcGJcunNuID2' || 
      target.email?.toLowerCase() === 'acooldumb123@gmail.com';

    if (isProtectedDirector && newRole !== 'director') {
      return NextResponse.json({ 
        error: 'Запрещено: основной аккаунт директора защищен и не может быть понижен в роли' 
      }, { status: 403 });
    }

    if (
      auth.user?.role === 'manager' &&
      !['customer', 'wholesale', 'courier'].includes(target.role || 'customer')
    ) {
      return NextResponse.json({ 
        error: 'Запрещено: менеджер может менять роли только обычным клиентам, оптовикам и курьерам' 
      }, { status: 403 });
    }

    const nextClientType = newRole === 'wholesale' ? 'wholesale' : 'retail';

    // Update user role in Neon PostgreSQL Single Source of Truth
    await client`
      UPDATE users
      SET role = ${newRole}, client_type = ${nextClientType}, updated_at = NOW()
      WHERE id = ${target.id};
    `;

    logAuditEvent({
      userId: auth.user?.id || staffUserId || null,
      action: 'ROLE_CHANGED',
      entityType: 'user',
      entityId: target.id,
      details: {
        newRole,
        previousRole: target.role,
        targetEmail: target.email,
        targetName: target.full_name,
        changedBy: auth.user?.email || staffUserId,
      },
    });

    const roleLabels: Record<string, string> = {
      customer: 'Клиент',
      wholesale: 'Оптовик',
      courier: 'Курьер',
      cashier: 'Кассир',
      manager: 'Менеджер',
      director: 'Директор',
    };

    return NextResponse.json({ 
      success: true, 
      message: `Роль пользователя ${target.email || target.full_name || target.id} изменена на "${roleLabels[newRole] || newRole}"`,
      user: {
        id: target.id,
        role: newRole,
      }
    });
  } catch (error: any) {
    console.error('[AdminUsers PATCH Error]:', error);
    return NextResponse.json({ error: error?.message || 'Ошибка изменения роли' }, { status: 500 });
  }
}

export async function DELETE(request: Request) {
  try {
    // 1. Strict Zero-Trust Security Check: Director only
    const auth = await verifyStaffSession(request, ['director']);
    if (!auth.authorized) {
      return NextResponse.json(
        { success: false, error: auth.error || 'Доступ запрещен: только для директоров' },
        { status: auth.status || 403 }
      );
    }

    const { searchParams } = new URL(request.url);
    let targetUid = searchParams.get('id') || searchParams.get('uid');
    let targetEmail = searchParams.get('email');

    if (!targetUid && !targetEmail) {
      try {
        const body = await request.json();
        targetUid = body.id || body.uid;
        if (!targetEmail) targetEmail = body.email;
      } catch {}
    }

    if (!targetUid && !targetEmail) {
      return NextResponse.json(
        { success: false, error: 'Не указан идентификатор (id) или email пользователя' },
        { status: 400 }
      );
    }

    // Protection check: Never delete director accounts
    if (
      targetUid === 'ohwKkhkKHmdaI5CkbcGJcunNuID2' ||
      targetUid === '09aENK2sWTYNE16eqVa1g5fBV9E2' ||
      (auth.user?.id && targetUid === auth.user.id) ||
      (targetEmail && (targetEmail.toLowerCase() === 'acooldumb123@gmail.com' || targetEmail.toLowerCase() === 'kamoliddint@gmail.com'))
    ) {
      return NextResponse.json(
        { success: false, error: 'Защита системы: Нельзя удалить аккаунт директора' },
        { status: 400 }
      );
    }

    // Lookup email from DB if not provided
    if (!targetEmail && targetUid && client && isDbConfigured()) {
      try {
        const rows = await client`SELECT email FROM users WHERE id = ${targetUid} LIMIT 1;`;
        if (rows && rows.length > 0) targetEmail = rows[0].email;
      } catch {}
    }

    let actualFbUid = targetUid;
    if (targetEmail) {
      try {
        const fbUser = await getFirebaseUserByEmail(targetEmail);
        if (fbUser?.uid) actualFbUid = fbUser.uid;
      } catch {}
    }

    // Delete from Firebase Auth
    let fbDeleted = false;
    let fbError: string | null = null;
    if (actualFbUid) {
      const fbRes = await deleteFirebaseUser(actualFbUid);
      fbDeleted = fbRes.success;
      if (!fbRes.success) fbError = fbRes.error || null;
    }

    // Delete from Neon PostgreSQL
    let neonDeleted = false;
    let neonError: string | null = null;
    if (client && isDbConfigured()) {
      try {
        if (targetEmail) {
          await client`DELETE FROM users WHERE id = ${targetUid || ''} OR email ILIKE ${targetEmail};`;
          await client`DELETE FROM audit_logs WHERE user_id = ${targetUid || ''} OR details::text ILIKE ${'%' + targetEmail + '%'};`;
        } else if (targetUid) {
          await client`DELETE FROM users WHERE id = ${targetUid};`;
          await client`DELETE FROM audit_logs WHERE user_id = ${targetUid};`;
        }
        neonDeleted = true;
      } catch (dbErr: any) {
        neonError = dbErr?.message || String(dbErr);
        console.error('[AdminUsers DELETE DB Error]:', dbErr);
      }
    }

    if (!neonDeleted && neonError) {
      return NextResponse.json(
        { success: false, error: `Ошибка базы данных Neon: ${neonError}` },
        { status: 500 }
      );
    }

    // Audit log
    try {
      await logAuditEvent({
        userId: auth.user?.id || 'director',
        action: 'USER_DELETED',
        entityType: 'user',
        entityId: targetUid || targetEmail || 'unknown',
        details: {
          email: targetEmail,
          deletedBy: auth.user?.email,
          firebaseDeleted: fbDeleted,
          neonDeleted,
          firebaseError: fbError,
        },
      });
    } catch {}

    return NextResponse.json({
      success: true,
      message: `Пользователь ${targetEmail || targetUid} успешно удален`,
      firebase: fbDeleted,
      neon: neonDeleted,
      firebaseError: fbError,
    });
  } catch (error: any) {
    console.error('[AdminUsers DELETE Error]:', error);
    return NextResponse.json(
      { success: false, error: error?.message || 'Ошибка удаления пользователя' },
      { status: 500 }
    );
  }
}
