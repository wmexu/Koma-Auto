import { Metadata } from 'next';
import ProductDetails from './ProductDetails';
import { getProductByIdFromDb } from '@/lib/products-db';
import { getServerViewer } from '@/lib/auth-session';
import { isStockBonusEnabled } from '@/lib/system-settings';
import { products as fallbackProducts } from '@/data/products';

type Props = {
  params: Promise<{ id: string }>;
};

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  try {
    const { id } = await params;
    const product = await getProductByIdFromDb(id);

    if (product) {
      return {
        title: `${product.name} - ${product.brand} | koma.com.kz`,
        description: `Купить ${product.name} (OEM: ${product.oem || product.article}) по выгодной цене.`,
      };
    }
  } catch (error) {
    console.error('Error generating metadata:', error);
  }

  return { title: 'Купить автозапчасти | koma.com.kz' };
}

export default async function ProductPage({ params }: Props) {
  const { id } = await params;
  const [viewer, stockBonusEnabled] = await Promise.all([
    getServerViewer(),
    isStockBonusEnabled(),
  ]);
  let initialProduct = null;
  try {
    initialProduct = await getProductByIdFromDb(id, Boolean(viewer?.isWholesale));
  } catch (error) {
    console.error('Error fetching initial product for SSR:', error);
  }

  if (!initialProduct) {
    initialProduct = fallbackProducts.find((p) => p.id === id || p.moySkladId === id) || null;
  }

  return (
    <ProductDetails
      id={id}
      initialProduct={initialProduct}
      initialStockBonusEnabled={stockBonusEnabled}
    />
  );
}
