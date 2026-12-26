import { createContext, useContext, useEffect, useMemo, useState } from 'react';

const STORAGE_KEY = 'creative.cart';
export const MAX_QTY = 99;

const CartContext = createContext(null);

function clampQty(value) {
  const number = Math.floor(Number(value));
  if (!Number.isFinite(number) || number < 1) return 1;
  return Math.min(number, MAX_QTY);
}

function readStored() {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((line) => line && line.id)
      .map((line) => ({
        id: String(line.id),
        name: String(line.name || ''),
        price: Number(line.price) || 0,
        imageUrl: line.imageUrl || null,
        qty: clampQty(line.qty),
      }));
  } catch {
    return [];
  }
}

/**
 * The cart lives in the browser, not in the database: a buyer who has not decided yet is
 * not a record the shop needs, and an order only becomes a real thing when it is placed.
 * It survives a reload and a closed tab, and follows the buyer between tabs.
 */
export function CartProvider({ children }) {
  const [items, setItems] = useState(readStored);

  useEffect(() => {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(items));
    } catch {
      // Private mode or a full quota: the cart still works for this visit.
    }
  }, [items]);

  useEffect(() => {
    function sync(event) {
      if (event.key === STORAGE_KEY) setItems(readStored());
    }
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, []);

  function add(product, qty = 1) {
    const id = String(product.id);
    const amount = clampQty(qty);
    setItems((current) => {
      const existing = current.find((line) => line.id === id);
      if (existing) {
        return current.map((line) =>
          line.id === id ? { ...line, qty: clampQty(line.qty + amount) } : line
        );
      }
      return [
        ...current,
        {
          id,
          name: product.name || '',
          price: Number(product.price) || 0,
          imageUrl: product.imageUrl || null,
          qty: amount,
        },
      ];
    });
  }

  function setQty(id, qty) {
    setItems((current) => current.map((line) => (line.id === id ? { ...line, qty: clampQty(qty) } : line)));
  }

  function remove(id) {
    setItems((current) => current.filter((line) => line.id !== id));
  }

  function clear() {
    setItems([]);
  }

  const value = useMemo(() => {
    const count = items.reduce((sum, line) => sum + line.qty, 0);
    const total = items.reduce((sum, line) => sum + line.price * line.qty, 0);
    return { items, count, total, add, setQty, remove, clear };
  }, [items]);

  return <CartContext.Provider value={value}>{children}</CartContext.Provider>;
}

export function useCart() {
  const ctx = useContext(CartContext);
  if (!ctx) throw new Error('useCart must be used inside <CartProvider>');
  return ctx;
}
