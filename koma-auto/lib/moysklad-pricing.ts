export const RETAIL_PRICETYPE_ID = '790c0464-4aa7-11f1-0a80-1ac70019f4b6';
export const WHOLESALE_PRICETYPE_ID = '8300595d-4e94-11f1-0a80-06380004a34a';

export interface MoySkladSalePriceEntry {
  value?: number;
  priceType?: {
    id?: string;
    name?: string;
    meta?: { href?: string };
  };
}

export interface ExtractedMoySkladPrices {
  retailPrice: number;
  wholesalePrice: number | null;
}

function matchesPriceType(
  entry: MoySkladSalePriceEntry,
  targetId: string,
  targetNames: string[]
): boolean {
  const id = entry?.priceType?.id || entry?.priceType?.meta?.href?.split('/').pop();
  if (id === targetId) return true;
  const name = (entry?.priceType?.name || '').trim().toLowerCase();
  return targetNames.some((n) => name === n.toLowerCase());
}

/**
 * Extracts retail and wholesale prices (in KZT) from MoySklad salePrices array.
 */
export function extractMoySkladPrices(
  salePrices?: MoySkladSalePriceEntry[] | null
): ExtractedMoySkladPrices {
  if (!Array.isArray(salePrices) || salePrices.length === 0) {
    return { retailPrice: 0, wholesalePrice: null };
  }

  const retailEntry =
    salePrices.find((sp) =>
      matchesPriceType(sp, RETAIL_PRICETYPE_ID, ['Цена розничная', 'Цена продажи'])
    ) || salePrices[0];

  const wholesaleEntry = salePrices.find((sp) =>
    matchesPriceType(sp, WHOLESALE_PRICETYPE_ID, ['Цена оптовая'])
  );

  const retailPrice = Math.max(0, Math.round((Number(retailEntry?.value) || 0) / 100));
  const rawWholesale = Math.round((Number(wholesaleEntry?.value) || 0) / 100);
  const wholesalePrice = rawWholesale > 0 ? rawWholesale : null;

  return { retailPrice, wholesalePrice };
}

let lastMoySkladCallAt = 0;
let pacingQueue: Promise<void> = Promise.resolve();

/**
 * Serializes and spaces outbound MoySklad requests within a worker
 * so burst calls stay well below MoySklad's 45 req / 3s hard limit.
 */
export function waitForMoySkladSlot(minIntervalMs = 250): Promise<void> {
  const next = pacingQueue.then(async () => {
    const now = Date.now();
    const waitMs = lastMoySkladCallAt + minIntervalMs - now;
    if (waitMs > 0) {
      await new Promise((r) => setTimeout(r, waitMs));
    }
    lastMoySkladCallAt = Date.now();
  });
  pacingQueue = next.catch(() => {});
  return next;
}
