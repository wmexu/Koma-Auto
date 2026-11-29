import dns from 'node:dns';
if (typeof dns.setDefaultResultOrder === 'function') {
  try { dns.setDefaultResultOrder('ipv4first'); } catch {}
}
import fs from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';

const RETAIL_PRICETYPE_ID = '790c0464-4aa7-11f1-0a80-1ac70019f4b6';
const WHOLESALE_PRICETYPE_ID = '8300595d-4e94-11f1-0a80-06380004a34a';

function loadEnvLocal() {
  const envPath = path.resolve('.env.local');
  const env = {};
  if (fs.existsSync(envPath)) {
    fs.readFileSync(envPath, 'utf8')
      .split(/\r?\n/)
      .forEach((line) => {
        const trimmed = line.trim();
        if (trimmed && !trimmed.startsWith('#') && trimmed.includes('=')) {
          const idx = trimmed.indexOf('=');
          let val = trimmed.slice(idx + 1).trim();
          if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
            val = val.slice(1, -1);
          }
          env[trimmed.slice(0, idx).trim()] = val;
        }
      });
  }
  return env;
}

function extractPrices(salePrices) {
  if (!Array.isArray(salePrices) || salePrices.length === 0) {
    return { retailPrice: 0, wholesalePrice: null };
  }
  const retailEntry =
    salePrices.find((sp) => {
      const id = sp?.priceType?.id || sp?.priceType?.meta?.href?.split('/').pop();
      const nm = (sp?.priceType?.name || '').trim().toLowerCase();
      return id === RETAIL_PRICETYPE_ID || nm === 'цена розничная' || nm === 'цена продажи';
    }) || salePrices[0];

  const wholesaleEntry = salePrices.find((sp) => {
    const id = sp?.priceType?.id || sp?.priceType?.meta?.href?.split('/').pop();
    const nm = (sp?.priceType?.name || '').trim().toLowerCase();
    return id === WHOLESALE_PRICETYPE_ID || nm === 'цена оптовая';
  });

  const retailPrice = Math.max(0, Math.round((Number(retailEntry?.value) || 0) / 100));
  const rawWholesale = Math.round((Number(wholesaleEntry?.value) || 0) / 100);
  return {
    retailPrice,
    wholesalePrice: rawWholesale > 0 ? rawWholesale : null,
  };
}

async function run() {
  const env = loadEnvLocal();
  const DATABASE_URL = env.DATABASE_URL || process.env.DATABASE_URL;
  const MOYSKLAD_TOKEN = env.MOYSKLAD_TOKEN || process.env.MOYSKLAD_TOKEN;
  const API_URL = env.MOYSKLAD_API_URL || process.env.MOYSKLAD_API_URL || 'https://api.moysklad.ru/api/remap/1.2';

  if (!DATABASE_URL || !MOYSKLAD_TOKEN) {
    console.error('[ERROR] DATABASE_URL and MOYSKLAD_TOKEN are required.');
    process.exit(1);
  }

  const sql = postgres(DATABASE_URL, { ssl: 'require' });
  await sql`ALTER TABLE my_sklad_products ADD COLUMN IF NOT EXISTS wholesale_price NUMERIC;`;

  const headers = {
    Authorization: `Bearer ${MOYSKLAD_TOKEN}`,
    Accept: 'application/json;charset=utf-8',
    'Accept-Encoding': 'gzip',
  };

  const batchSize = 1000;
  let offset = 0;
  let totalProcessed = 0;
  let updatedCount = 0;

  while (true) {
    const url = `${API_URL}/entity/product?limit=${batchSize}&offset=${offset}`;
    const res = await fetch(url, { headers });
    if (res.status === 429) {
      const waitMs = Number(res.headers.get('X-Lognex-Retry-TimeInterval')) || 3000;
      console.warn(`[429] Waiting ${waitMs}ms...`);
      await new Promise((r) => setTimeout(r, waitMs));
      continue;
    }
    if (!res.ok) {
      throw new Error(`MoySklad HTTP ${res.status}: ${await res.text()}`);
    }

    const data = await res.json();
    const rows = data.rows || [];
    if (rows.length === 0) break;

    const updates = rows.map((p) => {
      const { retailPrice, wholesalePrice } = extractPrices(p.salePrices);
      return {
        id: p.id,
        price: retailPrice,
        wholesale_price: wholesalePrice,
      };
    });

    await sql`
      UPDATE my_sklad_products AS m
      SET
        price = CASE
          WHEN EXISTS (
            SELECT 1 FROM discounted_products d
            WHERE d.product_id = m.id AND d.discount_type = 'real'
          ) THEN m.price
          ELSE v.price
        END,
        wholesale_price = v.wholesale_price,
        updated_at = NOW()
      FROM (
        SELECT * FROM jsonb_to_recordset(${JSON.stringify(updates)}::jsonb)
          AS x(id text, price numeric, wholesale_price numeric)
      ) AS v
      WHERE m.id = v.id;
    `;

    totalProcessed += rows.length;
    updatedCount += updates.filter((u) => u.wholesale_price !== null).length;
    offset += rows.length;
    console.log(`[Wholesale Sync] Processed ${totalProcessed} rows (with wholesale: ${updatedCount})`);

    if (rows.length < batchSize) break;
    await new Promise((r) => setTimeout(r, 350)); // ~2.85 req/sec
  }

  console.log(`[Wholesale Sync] Done. Total processed: ${totalProcessed}, wholesale populated: ${updatedCount}`);
  await sql.end();
}

run().catch((err) => {
  console.error('[Wholesale Sync] Fatal:', err);
  process.exit(1);
});
