import { NextResponse } from 'next/server';
import { getVerifiedCallerUid } from '@/lib/admin-auth';
import { SESSION_COOKIE_NAME, signSessionToken } from '@/lib/auth-session';

const COOKIE_MAX_AGE = 7 * 24 * 60 * 60; // 7 days

export async function POST(request: Request) {
  try {
    const uid = await getVerifiedCallerUid(request);
    if (!uid) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const token = signSessionToken(uid);
    const response = NextResponse.json({ success: true, uid });
    response.cookies.set(SESSION_COOKIE_NAME, token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      path: '/',
      maxAge: COOKIE_MAX_AGE,
    });
    return response;
  } catch (err) {
    console.error('[AuthSession POST] Error:', err);
    return NextResponse.json({ error: 'Failed to create session' }, { status: 500 });
  }
}

export async function DELETE() {
  const response = NextResponse.json({ success: true });
  const clearOptions = {
    httpOnly: true,
    sameSite: 'lax' as const,
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: 0,
  };
  response.cookies.set(SESSION_COOKIE_NAME, '', clearOptions);
  response.cookies.set('koma_staff_role', '', clearOptions);
  return response;
}
