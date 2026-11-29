'use client';

import { useState, useEffect, useRef } from 'react';
import Link from 'next/link';
import Image from 'next/image';
import { Trash2, ArrowRight, Heart, Grid2x2, Rows3, AlertTriangle, X } from 'lucide-react';
import { useCartStore, getVisualMaxStock } from '../../store/useCartStore';
import { useFavoritesStore } from '../../store/useFavoritesStore';
import { useAuthStore } from '../../store/useAuthStore';
import { useToastStore } from '../../store/useToastStore';
import { useRouter } from 'next/navigation';
import { auth } from '@/lib/firebase';
import ProductCard from '../../components/ProductCard/ProductCard';
import styles from './Cart.module.css';

interface AppliedPromo {
  code: string;
  type?: 'percent' | 'fixed';
  value?: number;
  discountAmount?: number;
  minCartTotal?: number;
  maxCartTotal?: number;
  maxDiscount?: number;
  title?: string;
  message?: string;
  isTestMode?: boolean;
  targetPrice?: number;
  disclaimer?: string;
}

export default function CartClient() {
  const router = useRouter();
  const { user, userProfile } = useAuthStore();
  const { addToast } = useToastStore();
  const { items, removeItem, updateQuantity, clearCart, getTotalPrice, setItems, stockBonusEnabled, setStockBonusEnabled } = useCartStore();
  const { toggleFavorite, isFavorite, items: favoriteItems, setItems: setFavoriteItems } = useFavoritesStore();

  const [cartGridColumns, setCartGridColumns] = useState<1 | 2>(1);
  const [favGridColumns, setFavGridColumns] = useState<1 | 2>(2);

  const [cartPage, setCartPage] = useState(1);
  const [favPage, setFavPage] = useState(1);
  
  const [promoCodeInput, setPromoCodeInput] = useState('');
  const [isApplyingPromo, setIsApplyingPromo] = useState(false);
  const [isCheckingStock, setIsCheckingStock] = useState(false);
  const [killSwitchActive, setKillSwitchActive] = useState(false);
  const [wholesalePricesEnabled, setWholesalePricesEnabled] = useState(false);
  const [appliedPromo, setAppliedPromo] = useState<AppliedPromo | null>(null);
  const [qtyInputs, setQtyInputs] = useState<Record<string, string>>({});

  const validItems = items.filter(item => item && (item.retailPrice ?? item.price) >= 500 && item.price > 0);
  const validFavoriteItems = favoriteItems.filter(item => item && (item.retailPrice ?? item.price) >= 500 && item.price > 0);
  const totalPrice = validItems.reduce((acc, item) => acc + item.price * item.quantity, 0);

  useEffect(() => {
    let cancelled = false;
    const cartIds = useCartStore.getState().items.map((i) => i?.id).filter(Boolean);
    const favIds = useFavoritesStore.getState().items.map((i) => i?.id).filter(Boolean);
    const allIds = Array.from(new Set([...cartIds, ...favIds]));
    if (allIds.length === 0) return;

    (async () => {
      try {
        const idToken = await user?.getIdToken?.().catch(() => null);
        const res = await fetch('/api/products/batch', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}),
          },
          body: JSON.stringify({ ids: allIds }),
        });
        if (!res.ok || cancelled) return;
        const fresh = await res.json();
        if (cancelled || !Array.isArray(fresh) || fresh.length === 0) return;
        const freshMap = new Map(fresh.map((p: any) => [p.id, p]));
        const curCart = useCartStore.getState().items;
        const curFavs = useFavoritesStore.getState().items;
        setItems(curCart.map((c) => {
          const f = freshMap.get(c.id);
          return f ? { ...f, quantity: c.quantity } : c;
        }));
        setFavoriteItems(curFavs.map((fv) => freshMap.get(fv.id) || fv));
      } catch {}
    })();

    return () => { cancelled = true; };
  }, [user?.uid, userProfile?.role, wholesalePricesEnabled, setItems, setFavoriteItems]);

  useEffect(() => {
    // Check emergency kill switch and wholesale pricing switch status
    fetch('/api/admin/settings')
      .then((res) => res.json())
      .then((data) => {
        if (data.success && data.settings) {
          setKillSwitchActive(Boolean(data.settings.killSwitchActive));
          setWholesalePricesEnabled(Boolean(data.settings.wholesalePricesEnabled));
          setStockBonusEnabled(Boolean(data.settings.stockBonusEnabled));
        }
      })
      .catch(() => {});

    const savedPromoRaw = sessionStorage.getItem('koma_promocode') || sessionStorage.getItem('koma_test_promocode');
    let codeToVerify = '';
    if (savedPromoRaw) {
      try {
        const parsed = JSON.parse(savedPromoRaw);
        codeToVerify = parsed.code || savedPromoRaw;
      } catch {
        codeToVerify = savedPromoRaw;
      }
    }

    if (codeToVerify && totalPrice > 0) {
      const activeEmail = (auth?.currentUser?.email || user?.email || userProfile?.email || '').trim().toLowerCase();
      const activeUid = auth?.currentUser?.uid || user?.uid || null;

      (async () => {
        try {
          const idToken = await (auth?.currentUser || user)?.getIdToken?.().catch(() => null);
          const res = await fetch('/api/promocode/validate', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}),
            },
            body: JSON.stringify({ 
              code: codeToVerify,
              cartTotal: totalPrice,
              userEmail: activeEmail,
              userId: activeUid,
              clientType: (userProfile?.role === 'wholesale' && wholesalePricesEnabled) ? 'wholesale' : 'retail',
            }),
          });
          const data = await res.json();
          if (data.valid) {
            setAppliedPromo(data);
          } else {
            sessionStorage.removeItem('koma_promocode');
            sessionStorage.removeItem('koma_test_promocode');
          }
        } catch {}
      })();
    }
  }, [user?.email, user?.uid, userProfile?.role, wholesalePricesEnabled, totalPrice]);

  // Reactive verification: when cart price changes, check if promo requirements are still met
  useEffect(() => {
    if (appliedPromo && !appliedPromo.isTestMode && totalPrice > 0) {
      if (appliedPromo.minCartTotal && totalPrice < appliedPromo.minCartTotal) {
        addToast(
          `Сумма вашей корзины слишком маленькая (минимум ${appliedPromo.minCartTotal.toLocaleString('ru-RU')} тенге). Промокод ${appliedPromo.code} не применен`,
          'error'
        );
        setAppliedPromo(null);
        sessionStorage.removeItem('koma_promocode');
      } else if (appliedPromo.maxCartTotal && totalPrice > appliedPromo.maxCartTotal) {
        addToast(
          `Сумма вашей корзины слишком большая (до ${appliedPromo.maxCartTotal.toLocaleString('ru-RU')} тенге). Промокод ${appliedPromo.code} не применен`,
          'error'
        );
        setAppliedPromo(null);
        sessionStorage.removeItem('koma_promocode');
      }
    }
  }, [totalPrice, appliedPromo]);

  const handleApplyPromo = async () => {
    const code = promoCodeInput.trim().toUpperCase();
    if (!code) {
      addToast('Введите промокод', 'error');
      return;
    }
    if (validItems.length === 0 || totalPrice <= 0) {
      addToast('Ваша корзина пуста. Добавьте товары перед применением промокода.', 'error');
      return;
    }

    const activeEmail = (auth?.currentUser?.email || user?.email || userProfile?.email || '').trim().toLowerCase();
    const activeUid = auth?.currentUser?.uid || user?.uid || null;

    setIsApplyingPromo(true);
    try {
      const idToken = await (auth?.currentUser || user)?.getIdToken?.().catch(() => null);
      const res = await fetch('/api/promocode/validate', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}),
        },
        body: JSON.stringify({ 
          code,
          cartTotal: totalPrice,
          userEmail: activeEmail,
          userId: activeUid,
          clientType: (userProfile?.role === 'wholesale' && wholesalePricesEnabled) ? 'wholesale' : 'retail',
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.valid) {
        addToast(data.error || 'Промокод недействителен', 'error');
        return;
      }

      setAppliedPromo(data);
      sessionStorage.setItem('koma_promocode', JSON.stringify({ code: data.code, timestamp: Date.now() }));
      setPromoCodeInput('');
      addToast(data.message || 'Промокод успешно применен!', 'success');
    } catch (e: any) {
      addToast('Ошибка при проверке промокода', 'error');
    } finally {
      setIsApplyingPromo(false);
    }
  };

  const handleRemovePromo = () => {
    const promoName = appliedPromo?.code || '';
    setAppliedPromo(null);
    sessionStorage.removeItem('koma_promocode');
    sessionStorage.removeItem('koma_test_promocode');
    addToast(appliedPromo?.isTestMode ? 'Тестовый режим отключен' : `Промокод ${promoName} отменен`, 'info');
  };
  
  const CART_ITEMS_PER_PAGE = 6;
  const FAV_ITEMS_PER_PAGE = 10;

  const cartHeaderRef = useRef<HTMLHeadingElement>(null);
  const favHeaderRef = useRef<HTMLHeadingElement>(null);

  const handleCartPageChange = (newPage: number) => {
    setCartPage(newPage);
    cartHeaderRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  const handleFavPageChange = (newPage: number) => {
    setFavPage(newPage);
    favHeaderRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  useEffect(() => {
    const savedCart = localStorage.getItem('cartGridColumns');
    if (savedCart) setCartGridColumns(Number(savedCart) as 1 | 2);

    const savedFav = localStorage.getItem('favGridColumns');
    if (savedFav) setFavGridColumns(Number(savedFav) as 1 | 2);
  }, []);

  const handleCartGridChange = (cols: 1 | 2) => {
    setCartGridColumns(cols);
    localStorage.setItem('cartGridColumns', cols.toString());
  };

  const handleFavGridChange = (cols: 1 | 2) => {
    setFavGridColumns(cols);
    localStorage.setItem('favGridColumns', cols.toString());
  };

  const handleProceedToCheckout = async () => {
    if (killSwitchActive) {
      addToast('Приём заказов на сайте временно приостановлен администрацией', 'error');
      return;
    }

    if (!user) {
      addToast('Чтобы заказывать товары, зарегистрируйтесь/войдите в аккаунт.', 'error');
      return;
    }

    setIsCheckingStock(true);
    try {
      const checkItems = validItems.map((item) => ({
        id: item.id,
        name: item.name,
        quantity: item.quantity,
      }));

      const res = await fetch('/api/cart/verify-stock', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: checkItems }),
      });

      const data = await res.json();
      if (!res.ok || data.valid === false) {
        if (Array.isArray(data.errors) && data.errors.length > 0) {
          data.errors.forEach((err: any) => {
            addToast(err.message, 'error');
            if (err.availableStock !== undefined && err.id) {
              if (err.availableStock <= 0) {
                removeItem(err.id);
              } else {
                updateQuantity(err.id, err.availableStock);
              }
            }
          });
        } else {
          addToast('Некоторые товары недоступны в выбранном количестве', 'error');
        }
        return;
      }

      router.push('/checkout');
    } catch (e: any) {
      console.error('Stock verification error:', e);
      router.push('/checkout');
    } finally {
      setIsCheckingStock(false);
    }
  };

  // Handle items deletion logic to adjust pages
  const cartTotalPages = Math.ceil(validItems.length / CART_ITEMS_PER_PAGE) || 1;
  const favTotalPages = Math.ceil(validFavoriteItems.length / FAV_ITEMS_PER_PAGE) || 1;

  useEffect(() => {
    if (cartPage > cartTotalPages) {
      setCartPage(cartTotalPages);
    }
  }, [validItems.length, cartTotalPages, cartPage]);

  useEffect(() => {
    if (favPage > favTotalPages) {
      setFavPage(favTotalPages);
    }
  }, [validFavoriteItems.length, favTotalPages, favPage]);

  const currentCartItems = validItems.slice((cartPage - 1) * CART_ITEMS_PER_PAGE, cartPage * CART_ITEMS_PER_PAGE);
  const currentFavItems = validFavoriteItems.slice((favPage - 1) * FAV_ITEMS_PER_PAGE, favPage * FAV_ITEMS_PER_PAGE);

  if (validItems.length === 0) {
    return (
      <div className={`container ${styles.emptyState}`}>
        <h2>Корзина пуста</h2>
        <p>Вы еще не добавили ни одного товара в корзину.</p>
        <Link href="/catalog" className={styles.continueBtn}>
          Перейти в каталог
        </Link>
        
        {validFavoriteItems.length > 0 && (
          <div className={styles.favoritesSectionEmpty}>
            <div className={styles.favoritesHeader}>
              <h2 className={styles.favoritesTitle}>Ваши избранные товары</h2>
              <div className={styles.gridToggle}>
                <button 
                  className={`${styles.gridToggleBtn} ${favGridColumns === 1 ? styles.active : ''}`}
                  onClick={() => handleFavGridChange(1)}
                >
                  <Rows3 size={20} />
                </button>
                <button 
                  className={`${styles.gridToggleBtn} ${favGridColumns === 2 ? styles.active : ''}`}
                  onClick={() => handleFavGridChange(2)}
                >
                  <Grid2x2 size={20} />
                </button>
              </div>
            </div>
            <div className={`${styles.favoritesGrid} ${favGridColumns === 1 ? styles.grid1 : styles.grid2}`}>
              {currentFavItems.map(item => (
                <ProductCard key={item.id} product={item} />
              ))}
            </div>
            
            {favTotalPages > 1 && (
              <div className={styles.pagination}>
                <button 
                  className={styles.pageBtn} 
                  disabled={favPage === 1}
                  onClick={() => handleFavPageChange(favPage - 1)}
                >
                  Назад
                </button>
                <span className={styles.pageInfo}>Страница {favPage} из {favTotalPages}</span>
                <button 
                  className={styles.pageBtn} 
                  disabled={favPage === favTotalPages}
                  onClick={() => handleFavPageChange(favPage + 1)}
                >
                  Вперед
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className={`container ${styles.cartPage}`}>
      <div className={styles.header}>
        <h1 className={styles.title} ref={cartHeaderRef}>Корзина</h1>
        <div className={styles.headerActions}>
          <div className={styles.gridToggle}>
            <button 
              className={`${styles.gridToggleBtn} ${cartGridColumns === 1 ? styles.active : ''}`}
              onClick={() => handleCartGridChange(1)}
            >
              <Rows3 size={20} />
            </button>
            <button 
              className={`${styles.gridToggleBtn} ${cartGridColumns === 2 ? styles.active : ''}`}
              onClick={() => handleCartGridChange(2)}
            >
              <Grid2x2 size={20} />
            </button>
          </div>
          <button onClick={clearCart} className={styles.clearBtn}>
            Очистить корзину
          </button>
        </div>
      </div>

      <div className={styles.content}>
        <div className={styles.itemsListContainer}>
          {killSwitchActive && (
            <div style={{
              display: 'flex',
              alignItems: 'center',
              gap: '14px',
              backgroundColor: '#fffbeb',
              border: '1px solid #fde68a',
              borderRadius: '12px',
              padding: '16px 20px',
              marginBottom: '20px',
              color: '#92400e',
              fontSize: '14px',
              lineHeight: 1.5,
            }}>
              <AlertTriangle size={24} style={{ color: '#d97706', flexShrink: 0 }} />
              <div>
                <strong style={{ display: 'block', fontSize: '15px', color: '#78350f', marginBottom: '2px' }}>
                  Приём заказов на сайте временно приостановлен
                </strong>
                Оформление покупок временно отключено администрацией магазина. Вы можете просматривать каталог и собирать корзину — возможность оплаты возобновится в ближайшее время.
              </div>
            </div>
          )}
          <div className={`${styles.itemsList} ${cartGridColumns === 1 ? styles.grid1 : styles.grid2}`}>
            {currentCartItems.map((item) => {
              const itemVisualStock = getVisualMaxStock(item.stock, stockBonusEnabled);
              return (
              <div key={item.id} className={styles.cartItem}>
                <Link href={`/product/${item.id}`} className={styles.itemImageWrapper}>
                  <Image
                    src={item.image || `https://placehold.co/400x400/F5F5F5/060F48?text=${encodeURIComponent(item.name.split(' ').slice(0, 2).join('\n'))}`}
                    alt={item.name}
                    width={100}
                    height={100}
                    className={styles.itemImage}
                    unoptimized
                  />
                </Link>
                
                <div className={styles.itemInfo}>
                  <Link href={`/product/${item.id}`} className={styles.itemName}>
                    {item.name}
                  </Link>
                  <div className={styles.itemMeta}>
                    OEM: {item.oem || item.article} | {item.brand}
                    {item.stock !== undefined && (
                      <span> • В наличии: {itemVisualStock} шт.</span>
                    )}
                  </div>
                </div>

                <div className={styles.itemActions}>
                  <div className={styles.quantity}>
                    <button 
                      onClick={() => {
                        setQtyInputs(prev => {
                          const copy = { ...prev };
                          delete copy[item.id];
                          return copy;
                        });
                        updateQuantity(item.id, item.quantity - 1);
                      }}
                      disabled={item.quantity <= 1}
                      aria-label="Уменьшить количество"
                    >-</button>
                    <input 
                      type="number" 
                      min={1}
                      max={itemVisualStock}
                      value={qtyInputs[item.id] !== undefined ? qtyInputs[item.id] : item.quantity}
                      aria-label="Количество"
                      onChange={(e) => {
                        const raw = e.target.value;
                        if (raw === '') {
                          setQtyInputs(prev => ({ ...prev, [item.id]: '' }));
                          return;
                        }
                        const num = parseInt(raw, 10);
                        if (!isNaN(num)) {
                          const maxStock = itemVisualStock;
                          if (num > maxStock) {
                            setQtyInputs(prev => ({ ...prev, [item.id]: String(maxStock) }));
                            updateQuantity(item.id, maxStock);
                            if (item.stock !== undefined) {
                              addToast(`Максимум в наличии: ${maxStock} шт.`, 'info');
                            }
                          } else if (num < 1) {
                            setQtyInputs(prev => ({ ...prev, [item.id]: '1' }));
                            updateQuantity(item.id, 1);
                          } else {
                            setQtyInputs(prev => ({ ...prev, [item.id]: String(num) }));
                            updateQuantity(item.id, num);
                          }
                        }
                      }}
                      onBlur={() => {
                        const current = qtyInputs[item.id];
                        if (current === '' || current === undefined || parseInt(current, 10) < 1) {
                          updateQuantity(item.id, 1);
                        }
                        setQtyInputs(prev => {
                          const copy = { ...prev };
                          delete copy[item.id];
                          return copy;
                        });
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.currentTarget.blur();
                        }
                      }}
                    />
                    <span className={styles.quantityText}>{item.quantity} шт.</span>
                    <button 
                      onClick={() => {
                        setQtyInputs(prev => {
                          const copy = { ...prev };
                          delete copy[item.id];
                          return copy;
                        });
                        updateQuantity(item.id, item.quantity + 1);
                      }}
                      disabled={item.stock !== undefined && item.quantity >= itemVisualStock}
                      title={item.stock !== undefined && item.quantity >= itemVisualStock ? `Достигнут максимум на складе (${itemVisualStock} шт.)` : undefined}
                      aria-label="Увеличить количество"
                    >+</button>
                  </div>
                  
                  <div className={styles.itemPrice}>
                    {(item.price * item.quantity).toLocaleString()} ₸
                  </div>

                  <div className={styles.itemActionsRight}>
                    <button
                      className={`${styles.cartFavoriteBtn} ${isFavorite(item.id) ? styles.active : ''}`}
                      onClick={() => toggleFavorite(item)}
                      aria-label="В избранное"
                    >
                      <Heart size={20} fill={isFavorite(item.id) ? 'currentColor' : 'none'} />
                    </button>
                    <button
                      className={styles.removeBtn}
                      onClick={() => removeItem(item.id)}
                      aria-label="Удалить"
                    >
                      <Trash2 size={20} />
                    </button>
                  </div>
                </div>
              </div>
              );
            })}
          </div>
          
          {cartTotalPages > 1 && (
            <div className={styles.pagination}>
              <button 
                className={styles.pageBtn} 
                disabled={cartPage === 1}
                onClick={() => handleCartPageChange(cartPage - 1)}
              >
                Назад
              </button>
              <span className={styles.pageInfo}>Страница {cartPage} из {cartTotalPages}</span>
              <button 
                className={styles.pageBtn} 
                disabled={cartPage === cartTotalPages}
                onClick={() => handleCartPageChange(cartPage + 1)}
              >
                Вперед
              </button>
            </div>
          )}
        </div>

        <div className={styles.summary}>
          <h3>Итого</h3>
          <div className={styles.summaryRow}>
            <span>Товары ({validItems.length})</span>
            <span>{totalPrice.toLocaleString()} ₸</span>
          </div>

          {/* Discount calculation */}
          {(() => {
            let discountAmount = 0;
            if (appliedPromo) {
              if (appliedPromo.isTestMode) {
                discountAmount = Math.max(0, totalPrice - (appliedPromo.targetPrice || 10));
              } else if (appliedPromo.type === 'percent' && appliedPromo.value) {
                let d = Math.round((totalPrice * appliedPromo.value) / 100);
                if (appliedPromo.maxDiscount && d > appliedPromo.maxDiscount) {
                  d = appliedPromo.maxDiscount;
                }
                discountAmount = d;
              } else if (appliedPromo.type === 'fixed' && appliedPromo.value) {
                discountAmount = Math.min(totalPrice, appliedPromo.value);
              }
            }
            const finalPayAmount = appliedPromo?.isTestMode 
              ? (appliedPromo.targetPrice || 10) 
              : Math.max(0, totalPrice - discountAmount);

            return (
              <>
                {appliedPromo?.isTestMode ? (
                  <div className={styles.discountRow}>
                    <span>Скидка (Тест-режим)</span>
                    <span>-{(totalPrice - (appliedPromo.targetPrice || 10)).toLocaleString('ru-RU')} ₸</span>
                  </div>
                ) : discountAmount > 0 ? (
                  <div className={styles.discountRow}>
                    <span>Скидка по промокоду ({appliedPromo?.code})</span>
                    <span>-{discountAmount.toLocaleString('ru-RU')} ₸</span>
                  </div>
                ) : null}

                {!appliedPromo?.isTestMode ? (
                  <>
                    <div className={styles.promoCode}>
                      <input
                        type="text"
                        placeholder="Промокод"
                        value={promoCodeInput}
                        onChange={(e) => setPromoCodeInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            handleApplyPromo();
                          }
                        }}
                      />
                      <button
                        type="button"
                        onClick={handleApplyPromo}
                        disabled={isApplyingPromo}
                      >
                        {isApplyingPromo ? 'Проверка...' : 'Применить'}
                      </button>
                    </div>

                    {appliedPromo && (
                      <div className={styles.activePromoTag}>
                        <div className={styles.activePromoInfo}>
                          <span>{appliedPromo.code}:</span>
                          <span className={styles.activePromoDiscount}>
                            Скидка -{discountAmount.toLocaleString('ru-RU')} ₸
                          </span>
                        </div>
                        <button
                          type="button"
                          className={styles.activePromoRemoveBtn}
                          onClick={handleRemovePromo}
                          title="Отменить промокод"
                        >
                          <X size={16} />
                        </button>
                      </div>
                    )}
                  </>
                ) : (
                  <div className={styles.testModeBanner}>
                    <div className={styles.testModeBannerHeader}>
                      <AlertTriangle size={18} />
                      <span>{appliedPromo.title || `РЕЖИМ ТЕСТИРОВАНИЯ (${appliedPromo.targetPrice || 10} ₸)`}</span>
                    </div>
                    <p className={styles.testModeBannerText}>
                      Активирован режим технического тестирования платформы. Сумма заказа снижена до {appliedPromo.targetPrice || 10} ₸ для верификации соединения с платёжным шлюзом ePay.
                    </p>
                    <div className={styles.testModeBannerLegal}>
                      <strong>Юридическое примечание:</strong> Настоящий заказ является демонстрационным техническим тестом и <u>не порождает обязательств</u> Продавца по передаче, комплектации или доставке товаров согласно ст. 447, 449 Гражданского кодекса Республики Казахстан.
                    </div>
                    <button
                      type="button"
                      onClick={handleRemovePromo}
                      className={styles.testModeRemoveBtn}
                    >
                      Отменить тест-режим
                    </button>
                  </div>
                )}

                <div className={`${styles.summaryRow} ${styles.totalRow}`}>
                  <span>К оплате</span>
                  <div className={styles.totalPrice}>
                    {discountAmount > 0 ? (
                      <>
                        <span className={styles.oldPriceCrossed}>
                          {totalPrice.toLocaleString('ru-RU')} ₸
                        </span>
                        <span className={styles.finalPayAmount}>
                          {finalPayAmount.toLocaleString('ru-RU')} ₸
                        </span>
                      </>
                    ) : (
                      <span className={styles.finalPayAmount}>
                        {totalPrice.toLocaleString('ru-RU')} ₸
                      </span>
                    )}
                  </div>
                </div>
              </>
            );
          })()}

          <button 
            className={styles.checkoutBtn} 
            onClick={handleProceedToCheckout}
            disabled={isCheckingStock || killSwitchActive}
            style={killSwitchActive ? { opacity: 0.6, cursor: 'not-allowed', filter: 'grayscale(0.6)' } : {}}
          >
            {killSwitchActive
              ? 'Приём заказов приостановлен'
              : isCheckingStock
              ? 'Проверка наличия...'
              : 'Перейти к оформлению'}{' '}
            {!killSwitchActive && <ArrowRight size={20} />}
          </button>
        </div>
      </div>
      
      {validFavoriteItems.length > 0 && (
        <div className={styles.favoritesSection}>
          <div className={styles.favoritesHeader}>
            <h2 className={styles.favoritesTitle} ref={favHeaderRef}>Ваши избранные товары</h2>
            <div className={styles.gridToggle}>
              <button 
                className={`${styles.gridToggleBtn} ${favGridColumns === 1 ? styles.active : ''}`}
                onClick={() => handleFavGridChange(1)}
              >
                <Rows3 size={20} />
              </button>
              <button 
                className={`${styles.gridToggleBtn} ${favGridColumns === 2 ? styles.active : ''}`}
                onClick={() => handleFavGridChange(2)}
              >
                <Grid2x2 size={20} />
              </button>
            </div>
          </div>
          <div className={`${styles.favoritesGrid} ${favGridColumns === 1 ? styles.grid1 : styles.grid2}`}>
            {currentFavItems.map(item => (
              <ProductCard key={item.id} product={item} />
            ))}
          </div>

          {favTotalPages > 1 && (
            <div className={styles.pagination}>
              <button 
                className={styles.pageBtn} 
                disabled={favPage === 1}
                onClick={() => handleFavPageChange(favPage - 1)}
              >
                Назад
              </button>
              <span className={styles.pageInfo}>Страница {favPage} из {favTotalPages}</span>
              <button 
                className={styles.pageBtn} 
                disabled={favPage === favTotalPages}
                onClick={() => handleFavPageChange(favPage + 1)}
              >
                Вперед
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
