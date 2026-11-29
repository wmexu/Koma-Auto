import { NextResponse } from 'next/server';
import { client, isDbConfigured } from '@/db';
import { db } from '@/lib/firebase';
import { doc, setDoc } from 'firebase/firestore';
import { logAuditEvent } from '@/lib/audit';
import { verifyStaffSession, getVerifiedCallerUid } from '@/lib/admin-auth';

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const { userId } = body;

    if (!userId) {
      return NextResponse.json({ error: 'Идентификатор пользователя не указан' }, { status: 400 });
    }

    // Zero-Trust: Caller must cryptographically prove ownership of this account OR be Director
    const verifiedUid = await getVerifiedCallerUid(request);
    let isAuthorized = Boolean(verifiedUid && verifiedUid === userId);
    if (!isAuthorized) {
      const staffAuth = await verifyStaffSession(request, ['director']);
      isAuthorized = staffAuth.authorized;
    }

    if (!isAuthorized) {
      return NextResponse.json({ error: 'Доступ запрещен: нельзя снять роль с чужого аккаунта' }, { status: 403 });
    }

    if (!isDbConfigured() || !client) {
      return NextResponse.json({ error: 'База данных недоступна' }, { status: 503 });
    }

    const existingRows = await client`
      SELECT role FROM users WHERE id = ${userId} LIMIT 1;
    `;
    if (!existingRows || existingRows.length === 0) {
      return NextResponse.json({ error: 'Пользователь не найден' }, { status: 404 });
    }

    const currentRole = existingRows[0].role;
    if (!['courier', 'cashier', 'manager', 'director'].includes(currentRole)) {
      return NextResponse.json({ error: 'Снятие роли доступно только для персонала' }, { status: 403 });
    }

    // Self-deactivation can never promote to wholesale; always revert strictly to retail customer.
    const newRole = 'customer';

    // 1. Downgrade in Neon PostgreSQL
    await client`
      UPDATE users
      SET role = ${newRole}, client_type = 'retail', updated_at = NOW()
      WHERE id = ${userId};
    `;

    // 2. Downgrade in Firestore
    try {
      await setDoc(
        doc(db, 'users', userId),
        { role: newRole, clientType: 'retail', updatedAt: new Date().toISOString() },
        { merge: true }
      );
    } catch (fbErr) {
      console.warn('[RoleDeactivate] Firestore update notice:', fbErr);
    }

    // 3. Record Audit
    logAuditEvent({
      userId,
      action: 'ROLE_REVOKED',
      entityType: 'user',
      entityId: userId,
      details: { revertedToRole: newRole, clientType: 'retail' },
      ipAddress: request.headers.get('x-forwarded-for') || null,
    });

    return NextResponse.json({
      success: true,
      message: 'Вы успешно вышли из статуса сотрудника',
      role: newRole,
      clientType: 'retail',
    });
  } catch (error: any) {
    console.error('[RoleDeactivate Error]:', error);
    return NextResponse.json({ error: error?.message || 'Ошибка снятия роли сотрудника' }, { status: 500 });
  }
}
