import { NextResponse } from 'next/server';
import { getAuthenticatedUserFromRequest } from '@/lib/auth-session';
import { getBatchProductsFromDb } from '@/lib/products-db';
import { isBrandBlacklisted } from '@/lib/brand-utils';

export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const ids = body?.ids;

    if (!Array.isArray(ids)) {
      return NextResponse.json({ error: 'ids must be an array' }, { status: 400 });
    }

    // Sanitize and cap to 100 items per request to prevent memory or socket abuse
    const sanitizedIds = ids.filter((id) => typeof id === 'string' && id.trim().length > 0).slice(0, 100);
    if (sanitizedIds.length === 0) {
      return NextResponse.json([]);
    }

    const viewer = await getAuthenticatedUserFromRequest(request);
    const isWholesale = Boolean(viewer?.isWholesale);

    // High-speed database lookup (<15ms) - Single Source of Truth
    // Zero MoySklad rate limit consumption: protects MoySklad from DDoS/flooding
    const dbProducts = await getBatchProductsFromDb(sanitizedIds, isWholesale);
    const filtered = (dbProducts || []).filter(
      (p) => (p.retailPrice ?? p.price) >= 500 && !isBrandBlacklisted(p.brand)
    );

    return NextResponse.json(
      filtered,
      isWholesale ? { headers: { 'Cache-Control': 'private, no-store' } } : undefined
    );
  } catch (error) {
    console.error('Error in batch products API:', error);
    return NextResponse.json({ error: 'Failed to fetch batch products' }, { status: 500 });
  }
}
