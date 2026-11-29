'use client';

import { useState, useEffect, useRef, useMemo } from 'react';
import Image from 'next/image';
import Link from 'next/link';
import { ShoppingCart, Heart, Box, Truck, CornerUpLeft, Loader2, ChevronLeft, ChevronRight, Rows3, Grid2x2, ArrowRight } from 'lucide-react';
import { Product, ProductVariant } from '../../../data/products';
import { useCartStore, getVisualMaxStock } from '../../../store/useCartStore';
import { useFavoritesStore } from '../../../store/useFavoritesStore';
import { useToastStore } from '../../../store/useToastStore';
import { useAuthStore } from '../../../store/useAuthStore';
import ProductCard from '../../../components/ProductCard/ProductCard';
import styles from './ProductDetails.module.css';

function WhatsAppIcon({ size = 20, className = '' }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      className={className}
      xmlns="http://www.w3.org/2000/svg"
      style={{ minWidth: size }}
    >
      <path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L0 24l6.335-1.662c1.746.953 3.71 1.456 5.711 1.457h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413Z" />
    </svg>
  );
}

interface DromFitmentModel {
  carName: string;
  generations: Array<{ title: string; code?: string }>;
}

function formatDromCompatibility(compatibility?: any): {
  models: DromFitmentModel[];
  engines: string[];
} {
  if (!compatibility) {
    return { models: [], engines: [] };
  }

  let list: string[] = [];
  if (Array.isArray(compatibility)) {
    list = compatibility;
  } else if (typeof compatibility === 'string') {
    try {
      const parsed = JSON.parse(compatibility);
      if (Array.isArray(parsed)) list = parsed;
      else list = [compatibility];
    } catch {
      list = [compatibility];
    }
  } else {
    return { models: [], engines: [] };
  }

  const modelMap = new Map<string, Array<{ title: string; code?: string }>>();
  const engineSet = new Set<string>();

  for (const raw of list) {
    if (!raw || typeof raw !== 'string') continue;
    const str = raw.trim();
    if (!str) continue;

    if (str.toLowerCase().startsWith('для двигателей:') || str.toLowerCase().startsWith('двигатели:')) {
      const engStr = str.split(':')[1] || '';
      engStr.split(',').forEach((e) => {
        const clean = e.trim();
        if (clean) engineSet.add(clean);
      });
      continue;
    }

    let carName = '';
    let genTitle = '';
    let code = '';

    if (str.includes('\n')) {
      const lines = str.split('\n').map((l) => l.trim()).filter(Boolean);
      carName = lines[0] || '';
      genTitle = lines[1] || '';
      code = lines[2] || '';
    } else if (str.includes('|')) {
      const parts = str.split('|').map((p) => p.trim());
      carName = parts[0] || '';
      genTitle = parts[1] || '';
      code = parts[2] || '';
    } else {
      const match = str.match(/^([^(]+)(?:\(([^)]+)\))?(.*)$/);
      if (match) {
        carName = match[1].trim();
        const paren = (match[2] || '').trim();
        const rest = (match[3] || '').trim();
        if (paren) {
          genTitle = paren;
        }
        if (rest) {
          code = rest;
        }
      } else {
        carName = str;
      }
    }

    if (!carName) continue;

    if (!modelMap.has(carName)) {
      modelMap.set(carName, []);
    }

    modelMap.get(carName)!.push({
      title: genTitle,
      code: code || undefined,
    });
  }

  const models: DromFitmentModel[] = [];
  modelMap.forEach((generations, carName) => {
    models.push({ carName, generations });
  });

  return { models, engines: Array.from(engineSet) };
}

export default function ProductDetails({
  id,
  initialProduct,
  initialStockBonusEnabled = false,
}: {
  id: string;
  initialProduct?: Product | null;
  initialStockBonusEnabled?: boolean;
}) {
  const { user, userProfile } = useAuthStore();
  const [stockBonusEnabled, setStockBonusEnabled] = useState(Boolean(initialStockBonusEnabled));
  const [product, setProduct] = useState<Product | null>(initialProduct || null);
  const [selectedVariantId, setSelectedVariantId] = useState<string | null>(
    initialProduct?.variants?.some((v) => v.id === id)
      ? id
      : (initialProduct?.variants?.[0]?.id || id)
  );
  const [similarProducts, setSimilarProducts] = useState<Product[]>([]);
  const [isLoading, setIsLoading] = useState(!initialProduct);
  const [mobileGridColumns, setMobileGridColumns] = useState<1 | 2>(2);

  const [activeTab, setActiveTab] = useState('specs');
  const [quantity, setQuantity] = useState(1);
  const [imageLoaded, setImageLoaded] = useState(false);
  const [isSwitchingVariant, setIsSwitchingVariant] = useState(false);
  const [currentImageIndex, setCurrentImageIndex] = useState(0);
  const [failedImages, setFailedImages] = useState<Record<number, boolean>>({});
  const [loadedSrc, setLoadedSrc] = useState<string | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const variantSwitchTimerRef = useRef<NodeJS.Timeout | null>(null);

  useEffect(() => {
    return () => {
      if (variantSwitchTimerRef.current) {
        clearTimeout(variantSwitchTimerRef.current);
      }
    };
  }, []);

  const handleVariantSelect = (variantId: string) => {
    if (variantId === selectedVariantId) return;

    if (variantSwitchTimerRef.current) {
      clearTimeout(variantSwitchTimerRef.current);
    }

    setSelectedVariantId(variantId);
    setIsSwitchingVariant(true);

    variantSwitchTimerRef.current = setTimeout(() => {
      setIsSwitchingVariant(false);
    }, 350);
  };

  useEffect(() => {
    setFailedImages({});
    setCurrentImageIndex(0);
    setImageLoaded(false);
    setLoadedSrc(null);
  }, [product?.id]);

  useEffect(() => {
    setCurrentImageIndex(0);
  }, [selectedVariantId]);
  
  const [touchStart, setTouchStart] = useState(0);
  const [touchEnd, setTouchEnd] = useState(0);

  const [showStickyBar, setShowStickyBar] = useState(false);
  const actionsRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const target = actionsRef.current;
    if (!target) return;

    const observer = new IntersectionObserver(
      ([entry]) => {
        const shouldShow = !entry.isIntersecting && entry.boundingClientRect.top < 0;
        setShowStickyBar(shouldShow);
      },
      {
        threshold: 0,
        rootMargin: '0px 0px 0px 0px',
      }
    );

    observer.observe(target);
    return () => observer.disconnect();
  }, []);
  
  const addItemToCart = useCartStore((state) => state.addItem);
  const { toggleFavorite, isFavorite } = useFavoritesStore();
  const addToast = useToastStore((state) => state.addToast);

  // Compute effective variants safely before any hooks
  const effectiveVariants: ProductVariant[] =
    product?.variants && product.variants.length > 0
      ? product.variants
      : product
      ? [
          {
            id: product.id,
            name: product.name,
            code: product.oem || product.article || '',
            brand: product.brand || 'Hyundai',
            tier: 1,
            price: product.price,
            oldPrice: product.oldPrice,
            stock: product.stock ?? (product.inStock ? 1 : 0),
            inStock: product.inStock,
            images: product.images,
            image: product.image,
            article: product.oem || product.article,
            oem: product.oem || product.article,
            description: product.description,
          },
        ]
      : [];

  const activeVariant: ProductVariant | undefined =
    effectiveVariants.find((v) => v.id === selectedVariantId) || effectiveVariants[0];

  const availableStock = Math.max(
    0,
    activeVariant?.stock ?? product?.stock ?? (activeVariant?.inStock || product?.inStock ? 1 : 0)
  );

  const getDisplayStock = (stk: number): number => {
    return getVisualMaxStock(stk, stockBonusEnabled);
  };
  const visualStock = getDisplayStock(availableStock);

  useEffect(() => {
    setStockBonusEnabled(Boolean(initialStockBonusEnabled));
    useCartStore.getState().setStockBonusEnabled(Boolean(initialStockBonusEnabled));
    fetch('/api/admin/settings')
      .then((r) => r.json())
      .then((d) => {
        if (d?.success && d?.settings) {
          const enabled = Boolean(d.settings.stockBonusEnabled);
          setStockBonusEnabled(enabled);
          useCartStore.getState().setStockBonusEnabled(enabled);
        }
      })
      .catch(() => {});
  }, [initialStockBonusEnabled]);

  // Hook 1: Saved grid preference from local storage
  useEffect(() => {
    const saved = localStorage.getItem('catalog_grid_pref');
    if (saved === '1' || saved === '2') {
      setMobileGridColumns(parseInt(saved, 10) as 1 | 2);
    }
  }, []);

  // Hook 2: Product and similar products fetching
  useEffect(() => {
    let isCancelled = false;

    const fetchProduct = async () => {
      try {
        if (!initialProduct) {
          setIsLoading(true);
        }
        const idToken = await user?.getIdToken?.().catch(() => null);
        const authHeaders = idToken ? { Authorization: `Bearer ${idToken}` } : undefined;
        const res = await fetch(`/api/products/${id}`, { headers: authHeaders });
        if (!res.ok) {
          if (!product && !isCancelled) setProduct(null);
          return;
        }
        const data = await res.json();
        if (!data || data.error || !data.name) {
          if (!product && !isCancelled) setProduct(null);
          return;
        }
        if (isCancelled) return;
        setProduct(data);

        if (data.variants && data.variants.length > 0) {
          setSelectedVariantId((prev) => {
            if (prev) return prev;
            if (data.variants.some((v: any) => v.id === id)) return id;
            return data.variants[0].id;
          });
        }
        
        // Fetch similar products intelligently
        let foundSimilar: Product[] = [];
        const isCurrentShock = (data.name || '').toLowerCase().includes('амортизатор');

        // 1. Try by category if category is valid and not 'other'
        if (data && data.category && data.category !== 'other' && data.category !== 'Автозапчасти') {
          try {
            const simRes = await fetch(`/api/products?category=${encodeURIComponent(data.category)}&limit=10`, { headers: authHeaders });
            const simData = await simRes.json();
            if (simData && simData.products) {
              foundSimilar = simData.products.filter(
                (p: Product) => p.id !== data.id && p.oem !== data.oem && (p.retailPrice ?? p.price) >= 500 && p.price > 0
              );
            }
          } catch (e) {
            console.error('Failed to fetch similar by category:', e);
          }
        }

        // 2. If fewer than 4 items, search by key terms from product name
        if (foundSimilar.length < 4 && data.name) {
          const cleanName = data.name.replace(/\b(Chevrolet|Hyundai|Kia|Daewoo|GM|UZ)\b/gi, '').trim();
          const words = cleanName.split(/\s+/).filter((w: string) => w.length > 2 && !w.startsWith('(') && !w.endsWith(')'));
          const searchKeyword = words.slice(0, 2).join(' ') || words[0] || '';

          if (searchKeyword && searchKeyword.length >= 3) {
            try {
              const kwRes = await fetch(`/api/products?search=${encodeURIComponent(searchKeyword)}&limit=10`, { headers: authHeaders });
              const kwData = await kwRes.json();
              if (kwData && kwData.products) {
                const kwProducts = kwData.products.filter(
                  (p: Product) =>
                    p.id !== data.id &&
                    p.oem !== data.oem &&
                    (p.retailPrice ?? p.price) >= 500 && p.price > 0 &&
                    !foundSimilar.some((s) => s.id === p.id)
                );
                foundSimilar = [...foundSimilar, ...kwProducts];
              }
            } catch (e) {
              console.error('Failed to fetch similar by keyword:', e);
            }
          }
        }

        // 3. If still fewer than 4, search by brand
        if (foundSimilar.length < 4 && data.brand) {
          try {
            const brandRes = await fetch(`/api/products?search=${encodeURIComponent(data.brand)}&limit=15`, { headers: authHeaders });
            const brandData = await brandRes.json();
            if (brandData && brandData.products) {
              const brandProducts = brandData.products.filter(
                (p: Product) =>
                  p.id !== data.id &&
                  p.oem !== data.oem &&
                  (p.retailPrice ?? p.price) >= 500 && p.price > 0 &&
                  !foundSimilar.some((s) => s.id === p.id) &&
                  (isCurrentShock || !p.name.toLowerCase().includes('амортизатор'))
              );
              foundSimilar = [...foundSimilar, ...brandProducts];
            }
          } catch (e) {
            console.error('Failed to fetch similar by brand:', e);
          }
        }

        // Never show shock absorbers for a non-shock-absorber product
        if (!isCurrentShock) {
          foundSimilar = foundSimilar.filter((p) => !p.name.toLowerCase().includes('амортизатор'));
        }

        if (!isCancelled) {
          setSimilarProducts(foundSimilar.slice(0, 4));
        }
      } catch (error) {
        console.error('Failed to fetch product:', error);
      } finally {
        if (!isCancelled) {
          setIsLoading(false);
        }
      }
    };

    fetchProduct();

    return () => {
      isCancelled = true;
    };
  }, [id, initialProduct, user?.uid, userProfile?.role, userProfile?.wholesalePricesEnabled]);

  const handleGridChange = (cols: 1 | 2) => {
    setMobileGridColumns(cols);
    localStorage.setItem('catalog_grid_pref', cols.toString());
  };

  // Safe early returns AFTER all hooks have executed
  if (isLoading) {
    return (
      <div className={`container ${styles.loadingState}`}>
        <Loader2 className={styles.spinner} size={48} />
        <p>Загрузка товара...</p>
      </div>
    );
  }

  if (!product || !product.name) {
    return (
      <div className="container" style={{ padding: '60px 0', textAlign: 'center' }}>
        <h1>Товар не найден</h1>
        <Link href="/catalog" style={{ color: 'var(--color-navy)', marginTop: '20px', display: 'inline-block' }}>
          Вернуться в каталог
        </Link>
      </div>
    );
  }

  const displayOem = activeVariant?.oem || product.oem || product.article || '';
  const currentPrice = activeVariant ? activeVariant.price : product.price;
  const currentOldPrice = activeVariant ? activeVariant.oldPrice : product.oldPrice;
  const isItemInStock = Boolean((activeVariant ? activeVariant.inStock : product.inStock) && availableStock > 0);
  const displayBrand = activeVariant ? activeVariant.brand : product.brand;

  const displayPrice = (currentPrice || 0) * (quantity || 1);
  const displayOldPrice = currentOldPrice ? currentOldPrice * (quantity || 1) : undefined;

  // Find genuine article (distinct from OEM code)
  const findArticle = () => {
    if (product.specs) {
      for (const [key, val] of Object.entries(product.specs)) {
        if (key.trim().toLowerCase() === 'артикул' && val) {
          return val;
        }
      }
    }
    if (activeVariant && (activeVariant as any).article && (activeVariant as any).article !== displayOem) {
      return (activeVariant as any).article;
    }
    if (product.article && product.article !== displayOem) {
      return product.article;
    }
    return displayOem || 'Не указан';
  };
  const displayArticle = findArticle();

  const brandStr = displayBrand && !product.name.toLowerCase().includes(displayBrand.toLowerCase())
    ? ` ${displayBrand}`
    : '';
  const oemStr = displayOem ? ` (oem. ${displayOem})` : '';
  const productLine = `${product.name}${brandStr}${oemStr}`;
  const productUrl = typeof window !== 'undefined' ? window.location.href : `https://koma.com.kz/product/${product.id}`;

  const whatsappText = `Здравствуйте! Хочу уточнить наличие и заказать:

${productLine}
Цена на сайте: ${displayPrice.toLocaleString()} ₸
Артикул: ${displayArticle}
${productUrl}

Подскажите, есть в наличии?`;
  const whatsappUrl = `https://wa.me/77079194462?text=${encodeURIComponent(whatsappText)}`;

  const favorite = isFavorite(activeVariant ? activeVariant.id : product.id);

  const handleAddToCart = () => {
    if (!isItemInStock) {
      addToast('Товара нет в наличии', 'error');
      return;
    }
    const target = activeVariant || product;
    const itemToAdd: Product = {
      ...product,
      id: target.id,
      moySkladId: ('moySkladId' in target && target.moySkladId) ? target.moySkladId : target.id,
      name: target.name || product.name,
      brand: target.brand || product.brand,
      price: target.price,
      oldPrice: target.oldPrice,
      retailPrice: target.retailPrice ?? product.retailPrice,
      isSale: target.isSale ?? product.isSale,
      stock: availableStock,
      inStock: target.inStock ?? product.inStock,
      article: ('oem' in target && target.oem) ? target.oem : (product.oem || product.article),
      oem: ('oem' in target && target.oem) ? target.oem : (product.oem || product.article),
    };
    addItemToCart(itemToAdd, quantity);
    addToast(`${target.brand || product.brand} добавлен в корзину`, 'success');
  };

  const handleToggleFavorite = () => {
    const target = activeVariant || product;
    const itemToToggle: Product = {
      ...product,
      id: target.id,
      name: target.name || product.name,
      brand: target.brand || product.brand,
      price: target.price,
      oldPrice: target.oldPrice,
      retailPrice: target.retailPrice ?? product.retailPrice,
      isSale: target.isSale ?? product.isSale,
      article: ('oem' in target && target.oem) ? target.oem : (product.oem || product.article),
      oem: ('oem' in target && target.oem) ? target.oem : (product.oem || product.article),
    };
    toggleFavorite(itemToToggle);
    if (!favorite) {
      addToast('Добавлено в избранное', 'info');
    } else {
      addToast('Удалено из избранного', 'info');
    }
  };

  // 1. Check if active variant has its own image(s)
  const activeVariantImages = (activeVariant?.images && activeVariant.images.length > 0)
    ? activeVariant.images
    : (activeVariant?.image ? [activeVariant.image] : null);

  // 2. If active variant has no image, inherit from the first sibling variant in effectiveVariants that HAS an image
  const firstSiblingWithImage = effectiveVariants.find(
    (v) => (v.images && v.images.length > 0) || (v.image && v.image.trim().length > 0)
  );
  const inheritedVariantImages = (firstSiblingWithImage?.images && firstSiblingWithImage.images.length > 0)
    ? firstSiblingWithImage.images
    : (firstSiblingWithImage?.image ? [firstSiblingWithImage.image] : null);

  // 3. Fallback to product images
  const productImages = (product.images && product.images.length > 0)
    ? product.images
    : (product.image ? [product.image] : null);

  // Priority: Active Variant's own image -> Inherited sibling's image -> Product's image -> empty
  const rawImages = (activeVariantImages && activeVariantImages.length > 0)
    ? activeVariantImages
    : (inheritedVariantImages && inheritedVariantImages.length > 0)
    ? inheritedVariantImages
    : (productImages && productImages.length > 0)
    ? productImages
    : [];

  const images = rawImages.filter((img): img is string => typeof img === 'string' && img.trim().length > 0);

  const placeholderText = encodeURIComponent(
    ((product.name || '').split(' ').slice(0, 2).join('\n')) || 'Koma'
  );
  const fallbackPlaceholder = `https://placehold.co/600x600/F5F5F5/060F48?text=${placeholderText}`;

  const currentDisplaySrc = useMemo(() => {
    if (images.length === 0) return fallbackPlaceholder;
    const idx = currentImageIndex < images.length ? currentImageIndex : 0;
    if (failedImages[idx]) return fallbackPlaceholder;
    return images[idx] || fallbackPlaceholder;
  }, [images, currentImageIndex, failedImages, fallbackPlaceholder]);

  // Synchronize image loaded state without resetting if the image URL is unchanged
  useEffect(() => {
    if (loadedSrc === currentDisplaySrc) {
      setImageLoaded(true);
      return;
    }

    if (imgRef.current && imgRef.current.complete && imgRef.current.naturalWidth > 0) {
      setImageLoaded(true);
      setLoadedSrc(currentDisplaySrc);
      return;
    }

    setImageLoaded(false);
  }, [currentDisplaySrc, loadedSrc]);

  // Safety timer: Never allow infinite skeleton under any circumstances
  useEffect(() => {
    if (imageLoaded) return;
    const timer = setTimeout(() => {
      setImageLoaded(true);
    }, 2000);
    return () => clearTimeout(timer);
  }, [imageLoaded, currentDisplaySrc]);

  const handleImageLoad = () => {
    setImageLoaded(true);
    setLoadedSrc(currentDisplaySrc);
  };

  const handleImageError = (index: number) => {
    setImageLoaded(true);
    setFailedImages((prev) => ({ ...prev, [index]: true }));
  };

  const nextImage = () => setCurrentImageIndex(prev => (prev === images.length - 1 ? 0 : prev + 1));
  const prevImage = () => setCurrentImageIndex(prev => (prev === 0 ? images.length - 1 : prev - 1));

  const isVisuallyLoaded = imageLoaded && !isSwitchingVariant;

  const dromData = formatDromCompatibility(product.compatibility);

  const handleTouchStart = (e: React.TouchEvent) => {
    setTouchStart(e.targetTouches[0].clientX);
  };

  const handleTouchMove = (e: React.TouchEvent) => {
    setTouchEnd(e.targetTouches[0].clientX);
  };

  const handleTouchEnd = () => {
    if (!touchStart || !touchEnd) return;
    const distance = touchStart - touchEnd;
    const isLeftSwipe = distance > 50;
    const isRightSwipe = distance < -50;
    
    if (isLeftSwipe && images.length > 1) {
      nextImage();
    }
    if (isRightSwipe && images.length > 1) {
      prevImage();
    }
    
    setTouchStart(0);
    setTouchEnd(0);
  };

  return (
    <div className={`container ${styles.productPage}`}>
      <div className={styles.breadcrumbs}>
        <Link href="/">Главная</Link>
        <span>/</span>
        <Link href="/catalog">Каталог</Link>
        <span>/</span>
        <span className={styles.current}>{product.name}</span>
      </div>

      <div className={styles.main}>
        <div className={styles.gallery}>
          <div 
            className={styles.imageWrapper}
            onTouchStart={handleTouchStart}
            onTouchMove={handleTouchMove}
            onTouchEnd={handleTouchEnd}
          >
            <div className={`${styles.skeleton} ${!isVisuallyLoaded ? styles.skeletonVisible : ''}`}></div>
            {images.length > 0 ? (
              images.map((imgSrc, index) => {
                const srcToUse = failedImages[index] ? fallbackPlaceholder : imgSrc;
                const isCurrent = index === currentImageIndex;
                return (
                  <Image
                    key={`${srcToUse}-${index}`}
                    ref={isCurrent ? imgRef : null}
                    src={srcToUse}
                    alt={`${product.name} - Фото ${index + 1}`}
                    fill
                    className={`${styles.image} ${isCurrent ? styles.activeImage : styles.hiddenImage} ${isVisuallyLoaded ? styles.loaded : ''}`}
                    onLoad={isCurrent ? handleImageLoad : undefined}
                    onError={() => handleImageError(index)}
                    priority={index === 0}
                    unoptimized
                  />
                );
              })
            ) : (
              <Image
                key={fallbackPlaceholder}
                ref={imgRef}
                src={fallbackPlaceholder}
                alt={product.name}
                fill
                className={`${styles.image} ${styles.activeImage} ${isVisuallyLoaded ? styles.loaded : ''}`}
                onLoad={handleImageLoad}
                onError={handleImageLoad}
                priority
                unoptimized
              />
            )}
            
            {images.length > 1 && (
              <>
                <div className={styles.sliderArrows}>
                  <button className={styles.arrowBtn} onClick={prevImage} aria-label="Предыдущее фото">
                    <ChevronLeft size={24} />
                  </button>
                  <button className={styles.arrowBtn} onClick={nextImage} aria-label="Следующее фото">
                    <ChevronRight size={24} />
                  </button>
                </div>
                <div className={styles.dots}>
                  {images.map((_, index) => (
                    <button
                      key={index}
                      className={`${styles.dot} ${index === currentImageIndex ? styles.active : ''}`}
                      onClick={() => setCurrentImageIndex(index)}
                      aria-label={`Перейти к фото ${index + 1}`}
                    />
                  ))}
                </div>
              </>
            )}
          </div>
        </div>

        <div className={styles.info}>
          <div className={styles.meta}>
            <span className={styles.article}>OEM: {displayOem}</span>
            <span className={styles.brand}>{displayBrand}</span>
          </div>

          <h1 className={styles.title}>{product.name}</h1>

          <div className={styles.status}>
            {isItemInStock ? (
              <span className={styles.inStock}>В наличии</span>
            ) : (
              <span className={styles.outOfStock}>Нет в наличии</span>
            )}
          </div>

          <div className={styles.priceBlock}>
            <div className={styles.prices}>
              <span className={styles.price}>{displayPrice.toLocaleString()} ₸</span>
              {displayOldPrice && (
                <span className={styles.oldPrice}>{displayOldPrice.toLocaleString()} ₸</span>
              )}
            </div>
          </div>

          {effectiveVariants.length > 0 && (
            <div className={styles.brandPickerSection}>
              <div className={styles.brandPickerHeader}>
                <span className={styles.brandPickerTitle}>
                  {effectiveVariants.length > 1 ? 'Выберите производителя' : 'Производитель'}
                </span>
                <span className={styles.brandPickerCount}>
                  {effectiveVariants.length > 1 ? `Вариантов: ${effectiveVariants.length}` : '1 вариант'}
                </span>
              </div>
              <div className={styles.brandGrid}>
                {effectiveVariants.map((v) => {
                  const isSelected = activeVariant ? v.id === activeVariant.id : true;
                  return (
                    <button
                      key={v.id}
                      type="button"
                      className={`${styles.brandOption} ${isSelected ? styles.brandOptionActive : ''} ${!v.inStock ? styles.brandOptionOutOfStock : ''}`}
                      onClick={() => handleVariantSelect(v.id)}
                    >
                      <div className={styles.brandOptionMain}>
                        <span className={styles.brandOptionName}>{v.brand}</span>
                        <span className={styles.brandOptionPrice}>{v.price.toLocaleString('ru-RU')} ₸</span>
                      </div>
                      <div className={styles.brandOptionStatus}>
                        {v.inStock && (v.stock === undefined || v.stock > 0) ? (
                          <span className={styles.variantBadgeInStock}>В наличии {getDisplayStock(v.stock ?? 1)} шт.</span>
                        ) : (
                          <span className={styles.variantBadgeOutOfStock}>Нет в наличии</span>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div className={styles.actions} ref={actionsRef}>
            <div className={styles.quantity}>
              <button 
                type="button"
                onClick={() => setQuantity(Math.max(1, quantity - 1))}
                disabled={quantity <= 1 || !isItemInStock}
              >-</button>
              <input type="number" value={quantity} readOnly />
              <button 
                type="button"
                onClick={() => setQuantity(Math.min(visualStock, quantity + 1))}
                disabled={!isItemInStock || quantity >= visualStock}
              >+</button>
            </div>
            
            <button
              className={`${styles.addToCartBtn} ${!isItemInStock ? styles.disabled : ''}`}
              onClick={handleAddToCart}
              disabled={!isItemInStock}
            >
              <ShoppingCart size={20} />
              В корзину
            </button>

            <button
              className={`${styles.favoriteBtn} ${favorite ? styles.active : ''}`}
              onClick={handleToggleFavorite}
            >
              <Heart size={24} fill={favorite ? 'currentColor' : 'none'} />
            </button>
          </div>

          <div className={styles.secondaryActions}>
            <a
              href={whatsappUrl}
              target="_blank"
              rel="noopener noreferrer"
              className={styles.whatsappBtn}
            >
              <WhatsAppIcon size={20} className={styles.whatsappIcon} />
              <span>Купить через WhatsApp</span>
            </a>
          </div>

          <div className={styles.benefits}>
            <div className={styles.benefit}>
              <Box size={24} />
              <div>
                <h4>Новая запчасть</h4>
                <p>Поставляется в транспортировочной упаковке</p>
              </div>
            </div>
            <div className={styles.benefit}>
              <Truck size={24} />
              <div>
                <h4>Доставка</h4>
                <p>Обработка заказа до 1 дня. Доставка 1 до 14 дней по РК</p>
              </div>
            </div>
            <div className={styles.benefit}>
              <CornerUpLeft size={24} />
              <div>
                <h4>Возврат</h4>
                <p>14 дней на возврат, после установки запчасти возврат невозможен</p>
              </div>
            </div>
          </div>
        </div>

        <div className={styles.tabsSection}>
          <div className={styles.tabsHeader}>
            <button
              className={`${styles.tabBtn} ${activeTab === 'specs' ? styles.activeTab : ''}`}
              onClick={() => setActiveTab('specs')}
            >
              Характеристики
            </button>
          </div>

          <div className={styles.tabContent}>
            {activeTab === 'specs' && (
              <div className={styles.specsList}>
                {displayOem && (
                  <div className={styles.specRow}>
                    <span className={styles.specName}>OEM номер</span>
                    <span className={styles.specValue}>{displayOem}</span>
                  </div>
                )}
                {displayBrand && (
                  <div className={styles.specRow}>
                    <span className={styles.specName}>Производитель</span>
                    <span className={styles.specValue}>{displayBrand}</span>
                  </div>
                )}
                {product.description && (
                  <div className={styles.specDescription}>
                    {product.description}
                  </div>
                )}
                {product.specs && Object.keys(product.specs).length > 0 && (
                  Object.entries(product.specs)
                    .filter(([key]) => !/^(производитель|бренд)$/i.test(key.trim()))
                    .map(([key, value]) => (
                      <div key={key} className={styles.specRow}>
                        <span className={styles.specName}>{key}</span>
                        <span className={styles.specValue}>{value}</span>
                      </div>
                    ))
                )}
                {!product.description && (!product.specs || Object.keys(product.specs).length === 0) && (
                  <p className={styles.specsEmpty}>Характеристики не указаны</p>
                )}

                {dromData.models.length > 0 ? (
                  <div className={styles.dromCompatibility}>
                    <h3 className={styles.dromTitle}>Подходит</h3>
                    {dromData.models.map((model, idx) => (
                      <div key={idx} className={styles.dromGroup}>
                        <div className={styles.dromCarName}>{model.carName}</div>
                        <div className={styles.dromGenerations}>
                          {model.generations.map((gen, gIdx) => (
                            <div key={gIdx} className={styles.dromGenItem}>
                              {gen.title && <div className={styles.dromGenTitle}>{gen.title}</div>}
                              {gen.code && <div className={styles.dromGenCode}>{gen.code}</div>}
                            </div>
                          ))}
                        </div>
                      </div>
                    ))}
                    {dromData.engines.length > 0 && (
                      <div className={styles.dromEnginesRow}>
                        <div className={styles.dromEnginesLabel}>Для двигателей</div>
                        <div className={styles.dromEnginesValue}>{dromData.engines.join(', ')}</div>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className={styles.managerConsultation}>
                    <span className={styles.managerPrefix}>Применяемость:</span>
                    <a
                      href={`https://wa.me/77079194462?text=${encodeURIComponent(
                        `Здравствуйте! Подскажите, пожалуйста, подходит ли деталь ${product.name} (OEM: ${displayOem || product.article}) на мой автомобиль? VIN: `
                      )}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className={styles.managerLink}
                    >
                      <span>Связаться с менеджером</span>
                      <ArrowRight size={14} className={styles.managerArrow} />
                    </a>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {similarProducts.length > 0 && (
        <div className={styles.similar}>
          <div className={styles.similarHeader}>
            <h2 className={styles.similarTitle}>Похожие товары</h2>
            <div className={styles.gridToggle}>
              <button
                type="button"
                className={`${styles.gridToggleBtn} ${mobileGridColumns === 1 ? styles.active : ''}`}
                onClick={() => handleGridChange(1)}
                aria-label="1 колонка"
              >
                <Rows3 size={20} />
              </button>
              <button
                type="button"
                className={`${styles.gridToggleBtn} ${mobileGridColumns === 2 ? styles.active : ''}`}
                onClick={() => handleGridChange(2)}
                aria-label="2 колонки"
              >
                <Grid2x2 size={20} />
              </button>
            </div>
          </div>
          <div className={`${styles.similarGrid} ${mobileGridColumns === 1 ? styles.grid1 : styles.grid2}`}>
            {similarProducts.map((p) => (
              <ProductCard key={p.id} product={p} />
            ))}
          </div>
        </div>
      )}

      {/* Sticky Buy Bar for Mobile */}
      <div className={`${styles.stickyBuyBar} ${showStickyBar ? styles.stickyVisible : ''}`}>
        <div className={styles.stickyPriceCol}>
          <span className={styles.stickyPrice}>{displayPrice.toLocaleString()} ₸</span>
          {displayOldPrice && (
            <span className={styles.stickyOldPrice}>{displayOldPrice.toLocaleString()} ₸</span>
          )}
        </div>
        <div className={styles.stickyActionsCol}>
          <button
            className={`${styles.stickyCartBtn} ${!isItemInStock ? styles.disabled : ''}`}
            onClick={handleAddToCart}
            disabled={!isItemInStock}
          >
            <ShoppingCart size={18} />
            <span>{isItemInStock ? 'В корзину' : 'Нет в наличии'}</span>
          </button>
          <a
            href={whatsappUrl}
            target="_blank"
            rel="noopener noreferrer"
            className={styles.stickyWhatsAppBtn}
            aria-label="Купить через WhatsApp"
          >
            <WhatsAppIcon size={20} className={styles.whatsappIcon} />
          </a>
        </div>
      </div>
    </div>
  );
}
