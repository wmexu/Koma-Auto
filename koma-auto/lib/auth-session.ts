import crypto from 'node:crypto';
import { cookies } from 'next/headers';
import { client, isDbConfigured } from '@/db';
import { verifyFirebaseTokenInfo } from '@/lib/admin-auth';
import { isWholesalePricesEnabled } from '@/lib/system-settings';

export const SESSION_COOKIE_NAME = 'koma_session';
const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days

export interface AuthenticatedViewer {
  uid: string;
  email: string | null;
  fullName: string | null;
  role: string;
  isWholesale: boolean;
  isBlocked: boolean;
}

function getSessionSecret(): Buffer {
  const rawSecret =
    process.env.SESSION_SECRET ||
    process.env.ADMIN_SECRET_KEY ||
    process.env.HALYK_EPAY_CLIENT_SECRET ||
    process.env.NEXT_PUBLIC_FIREBASE_API_KEY ||
    'koma_fallback_dev_secret';
  return crypto.createHmac('sha256', rawSecret).update('koma_session_key_v1').digest();
}

export function signSessionToken(uid: string): string {
  const exp = Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS;
  const payload = Buffer.from(JSON.stringify({ uid, exp }), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', getSessionSecret()).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

export function verifySessionToken(token?: string | null): { uid: string } | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  if (!payload || !sig) return null;

  const expectedSig = crypto
    .createHmac('sha256', getSessionSecret())
    .update(payload)
    .digest('base64url');

  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }

  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!parsed?.uid || typeof parsed.uid !== 'string') return null;
    if (!parsed?.exp || Math.floor(Date.now() / 1000) > Number(parsed.exp)) return null;
    return { uid: parsed.uid };
  } catch {
    return null;
  }
}

function parseCookieHeader(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  const pairs = cookieHeader.split(';');
  for (const pair of pairs) {
    const idx = pair.indexOf('=');
    if (idx === -1) continue;
    const key = pair.slice(0, idx).trim();
    if (key === name) {
      return decodeURIComponent(pair.slice(idx + 1).trim());
    }
  }
  return null;
}

async function resolveViewerByUid(uid: string, tokenEmail?: string | null): Promise<AuthenticatedViewer | null> {
  const cleanUid = String(uid).trim();
  if (!cleanUid) return null;

  const isProtectedDirector =
    cleanUid === 'ohwKkhkKHmdaI5CkbcGJcunNuID2' ||
    Boolean(tokenEmail && tokenEmail.toLowerCase().trim() === 'acooldumb123@gmail.com');

  if (!isDbConfigured() || !client) {
    return {
      uid: cleanUid,
      email: tokenEmail || null,
      fullName: null,
      role: isProtectedDirector ? 'director' : 'customer',
      isWholesale: false,
      isBlocked: false,
    };
  }

  try {
    let rows = await client`
      SELECT id, email, full_name, role, is_blocked, blocked_until
      FROM users
      WHERE id = ${cleanUid}
      LIMIT 1;
    `;

    if ((!rows || rows.length === 0) && tokenEmail) {
      rows = await client`
        SELECT id, email, full_name, role, is_blocked, blocked_until
        FROM users
        WHERE LOWER(email) = LOWER(${tokenEmail.trim()})
        LIMIT 1;
      `;
    }

    if (!rows || rows.length === 0) {
      return {
        uid: cleanUid,
        email: tokenEmail || null,
        fullName: null,
        role: isProtectedDirector ? 'director' : 'customer',
        isWholesale: false,
        isBlocked: false,
      };
    }

    const u = rows[0];
    const isBlocked = Boolean(u.is_blocked || (u.blocked_until && new Date() < new Date(u.blocked_until)));
    const role = isProtectedDirector ? 'director' : u.role || 'customer';
    const isWholesaleRole = !isBlocked && role === 'wholesale';
    const isWholesale = isWholesaleRole ? await isWholesalePricesEnabled() : false;

    return {
      uid: u.id,
      email: u.email || tokenEmail || null,
      fullName: u.full_name || null,
      role,
      isWholesale,
      isBlocked,
    };
  } catch (err) {
    console.warn('[AuthSession] Viewer lookup error:', err);
    return null;
  }
}

/**
 * Cryptographically authenticates caller from Bearer Firebase ID token or signed HttpOnly session cookie.
 */
export async function getAuthenticatedUserFromRequest(
  request: Request
): Promise<AuthenticatedViewer | null> {
  const authHeader = request.headers.get('authorization');
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token && token.includes('.')) {
      const info = await verifyFirebaseTokenInfo(token);
      if (info?.uid) {
        return resolveViewerByUid(info.uid, info.email);
      }
    }
  }

  const cookieVal = parseCookieHeader(request.headers.get('cookie'), SESSION_COOKIE_NAME);
  const session = verifySessionToken(cookieVal);
  if (session?.uid) {
    return resolveViewerByUid(session.uid);
  }

  return null;
}

/**
 * Server Component helper reading signed HttpOnly session cookie via Next.js async cookies().
 */
export async function getServerViewer(): Promise<AuthenticatedViewer | null> {
  try {
    const cookieStore = await cookies();
    const cookieVal = cookieStore.get(SESSION_COOKIE_NAME)?.value;
    const session = verifySessionToken(cookieVal);
    if (!session?.uid) return null;
    return resolveViewerByUid(session.uid);
  } catch {
    return null;
  }
}
