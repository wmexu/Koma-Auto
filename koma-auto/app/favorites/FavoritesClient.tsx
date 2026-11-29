'use client';

import { useState, useEffect, useRef } from 'react';
import Link from 'next/link';
import ProductCard from '../../components/ProductCard/ProductCard';
import { useFavoritesStore } from '../../store/useFavoritesStore';
import { useAuthStore } from '../../store/useAuthStore';
import styles from './Favorites.module.css';

export default function FavoritesClient() {
  const { items, setItems } = useFavoritesStore();
  const { user, userProfile } = useAuthStore();
  const validItems = items.filter(item => item && (item.retailPrice ?? item.price) >= 500 && item.price > 0);
  const [page, setPage] = useState(1);
  const ITEMS_PER_PAGE = 10;
  const headerRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    let cancelled = false;
    const ids = useFavoritesStore.getState().items.map(i => i?.id).filter(Boolean);
    if (ids.length === 0) return;

    (async () => {
      try {
        const idToken = await user?.getIdToken?.().catch(() => null);
        const res = await fetch('/api/products/batch', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}),
          },
          body: JSON.stringify({ ids }),
        });
        if (!res.ok || cancelled) return;
        const fresh = await res.json();
        if (!cancelled && Array.isArray(fresh) && fresh.length > 0) {
          const freshMap = new Map(fresh.map((p: any) => [p.id, p]));
          const next = useFavoritesStore.getState().items.map(it => freshMap.get(it.id) || it);
          setItems(next);
        }
      } catch {}
    })();

    return () => { cancelled = true; };
  }, [user?.uid, userProfile?.role, userProfile?.wholesalePricesEnabled, setItems]);

  const totalPages = Math.ceil(validItems.length / ITEMS_PER_PAGE) || 1;

  const handlePageChange = (newPage: number) => {
    setPage(newPage);
    headerRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  useEffect(() => {
    if (page > totalPages) {
      setPage(totalPages);
    }
  }, [validItems.length, totalPages, page]);

  const currentItems = validItems.slice((page - 1) * ITEMS_PER_PAGE, page * ITEMS_PER_PAGE);

  if (validItems.length === 0) {
    return (
      <div className={`container ${styles.emptyState}`}>
        <h2>В избранном пока ничего нет</h2>
        <p>Добавляйте товары в избранное, чтобы не потерять их.</p>
        <Link href="/catalog" className={styles.continueBtn}>
          Перейти в каталог
        </Link>
      </div>
    );
  }

  return (
    <div className={`container ${styles.favoritesPage}`}>
      <div className={styles.header}>
        <h1 className={styles.title} ref={headerRef}>Избранное</h1>
        <span className={styles.count}>{validItems.length} товаров</span>
      </div>

      <div className={styles.productsGrid}>
        {currentItems.map((product) => (
          <ProductCard key={product.id} product={product} />
        ))}
      </div>

      {totalPages > 1 && (
        <div className={styles.pagination}>
          <button 
            className={styles.pageBtn} 
            disabled={page === 1}
            onClick={() => handlePageChange(page - 1)}
          >
            Назад
          </button>
          <span className={styles.pageInfo}>Страница {page} из {totalPages}</span>
          <button 
            className={styles.pageBtn} 
            disabled={page === totalPages}
            onClick={() => handlePageChange(page + 1)}
          >
            Вперед
          </button>
        </div>
      )}
    </div>
  );
}
