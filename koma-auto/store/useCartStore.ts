import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { Product } from '../data/products';

export interface CartItem extends Product {
  quantity: number;
}

export const getVisualMaxStock = (stock?: number, stockBonusEnabled = false): number => {
  if (stock === undefined || stock === null) return 999;
  if (stock <= 0) return 0;
  return stockBonusEnabled ? stock + 5 : stock;
};

interface CartState {
  items: CartItem[];
  stockBonusEnabled: boolean;
  setStockBonusEnabled: (enabled: boolean) => void;
  addItem: (product: Product, quantity?: number) => void;
  removeItem: (productId: string) => void;
  updateQuantity: (productId: string, quantity: number) => void;
  clearCart: () => void;
  setItems: (items: CartItem[]) => void;
  getTotalItems: () => number;
  getTotalPrice: () => number;
}

export const useCartStore = create<CartState>()(
  persist(
    (set, get) => ({
      items: [],
      stockBonusEnabled: false,
      setStockBonusEnabled: (enabled) => set({ stockBonusEnabled: Boolean(enabled) }),
      addItem: (product, qty = 1) => {
        if (!product || (product.retailPrice ?? product.price) < 500 || product.price <= 0) return;
        set((state) => {
          const existingItem = state.items.find((item) => item.id === product.id);
          const stockVal = product.stock ?? existingItem?.stock;
          const maxStock = getVisualMaxStock(stockVal, state.stockBonusEnabled);
          if (maxStock <= 0) return state;
          if (existingItem) {
            const newQty = Math.min(maxStock, existingItem.quantity + Math.max(1, qty));
            return {
              items: state.items.map((item) =>
                item.id === product.id ? { ...item, ...product, quantity: newQty } : item
              ),
            };
          }
          const initialQty = Math.min(maxStock, Math.max(1, qty));
          return { items: [...state.items, { ...product, quantity: initialQty }] };
        });
      },
      removeItem: (productId) => {
        set((state) => ({
          items: state.items.filter((item) => item.id !== productId),
        }));
      },
      updateQuantity: (productId, quantity) => {
        set((state) => ({
          items: state.items.map((item) => {
            if (item.id !== productId) return item;
            const maxStock = getVisualMaxStock(item.stock, state.stockBonusEnabled);
            return { ...item, quantity: Math.min(maxStock, Math.max(1, quantity)) };
          }),
        }));
      },
      clearCart: () => {
        try {
          if (typeof window !== 'undefined') {
            localStorage.removeItem('koma-cart-storage');
          }
        } catch (e) {}
        set({ items: [] });
      },
      setItems: (items) =>
        set({ items: items.filter((item) => item && (item.retailPrice ?? item.price) >= 500 && item.price > 0) }),
      getTotalItems: () => {
        return get()
          .items.filter((i) => (i.retailPrice ?? i.price) >= 500 && i.price > 0)
          .reduce((total, item) => total + item.quantity, 0);
      },
      getTotalPrice: () => {
        return get()
          .items.filter((i) => (i.retailPrice ?? i.price) >= 500 && i.price > 0)
          .reduce((total, item) => total + item.price * item.quantity, 0);
      },
    }),
    {
      name: 'koma-cart-storage',
      partialize: (state) => ({ items: state.items }),
      merge: (persistedState: any, currentState) => ({
        ...currentState,
        ...persistedState,
        items: (persistedState?.items || []).filter(
          (item: CartItem) => item && (item.retailPrice ?? item.price) >= 500 && item.price > 0
        ),
      }),
    }
  )
);
