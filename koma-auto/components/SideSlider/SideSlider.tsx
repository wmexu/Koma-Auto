'use client';

import { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { Product } from '../../data/products';
import { useAuthStore } from '../../store/useAuthStore';
import SideSliderCard from './SideSliderCard';
import styles from './SideSlider.module.css';

interface SideSliderProps {
  products: Product[];
}

export default function SideSlider({ products: initialProducts }: SideSliderProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const { user, userProfile } = useAuthStore();
  const [products, setProducts] = useState<Product[]>(initialProducts || []);

  useEffect(() => {
    setProducts(initialProducts || []);
  }, [initialProducts]);

  useEffect(() => {
    let cancelled = false;
    const isWholesale = userProfile?.role === 'wholesale' && Boolean(userProfile?.wholesalePricesEnabled);
    if (!isWholesale || !user || !initialProducts || initialProducts.length === 0) {
      if (!isWholesale) setProducts(initialProducts || []);
      return;
    }

    (async () => {
      try {
        const idToken = await user.getIdToken().catch(() => null);
        if (!idToken || cancelled) return;
        const res = await fetch('/api/products/batch', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify({ ids: initialProducts.map((p) => p.id) }),
        });
        if (!res.ok || cancelled) return;
        const updated: Product[] = await res.json();
        if (!cancelled && Array.isArray(updated) && updated.length > 0) {
          setProducts(updated);
        }
      } catch {}
    })();

    return () => {
      cancelled = true;
    };
  }, [user, userProfile?.role, userProfile?.wholesalePricesEnabled, initialProducts]);

  const scroll = (direction: 'left' | 'right') => {
    if (scrollRef.current) {
      const { clientWidth } = scrollRef.current;
      const scrollAmount = direction === 'left' ? -clientWidth : clientWidth;
      scrollRef.current.scrollBy({ left: scrollAmount, behavior: 'smooth' });
    }
  };

  const validProducts = (products || []).filter(
    (p) => (p.retailPrice ?? p.price) >= 500 && p.price > 0
  );

  if (validProducts.length === 0) {
    return null; // Fallback handled by parent if necessary
  }

  return (
    <div className={styles.sliderContainer}>
      <div className={styles.header}>
        <h3 className={styles.title}>Специально для вас</h3>
        <div className={styles.controls}>
          <button className={styles.controlBtn} onClick={() => scroll('left')} aria-label="Previous">
            <ChevronLeft size={20} />
          </button>
          <button className={styles.controlBtn} onClick={() => scroll('right')} aria-label="Next">
            <ChevronRight size={20} />
          </button>
        </div>
      </div>

      <div className={styles.scrollArea} ref={scrollRef}>
        {validProducts.map((product) => (
          <div key={product.id} className={styles.slideItem}>
            <SideSliderCard product={product} />
          </div>
        ))}
      </div>
    </div>
  );
}
