import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { track, CURRENCY } from "./analytics";
import type { Product } from "@/lib/api/mappers";
import type { Size } from "@/lib/visuals";
import { serializeCartCookie } from "@/lib/cart-cookie";
import { CART_CLEARED_COOKIE } from "@/lib/checkout-post";
import { cartLineProblem, clampCartQty, sizeAvailable } from "@/lib/stock-rule";

/** A cart line that cannot be checked out as it stands: sold out, out of
 *  season, or more bottles than are left. Checkout is blocked until it is fixed. */
export const isUnavailableLine = (product: Product, size: Size, qty: number): boolean =>
  cartLineProblem(product, size, qty) !== null;

/** The size a one-tap "quick add" should use: the largest size with stock > 0,
 *  otherwise the largest size the product sells (shown as sold out; the add
 *  button is disabled then). */
export function quickAddSize(product: Product): Size {
  // Prefer the largest size that has live stock available.
  const inStock = (["650ml", "330ml"] as const).find((s) => sizeAvailable(product, s) > 0);
  if (inStock) return inStock;
  // Fall back to the largest size the product sells (sold out).
  if (product.variantIds["650ml"]) return "650ml";
  if (product.variantIds["330ml"]) return "330ml";
  return "650ml";
}

export interface CartItem {
  id: string;
  product: Product;
  size: Size;
  variantId: string;
  unitPrice: number;
  qty: number;
}

/** The most recent add-to-cart, so the page can confirm it without opening the
 *  cart. `at` changes on every add (even of the same juice) so listeners can
 *  key an effect on it. */
export interface LastAdded {
  at: number;
  product: Product;
  size: Size;
  unitPrice: number;
}

/** A tap on "add" that could not add: every bottle we can sell is already in
 *  the cart. `at` changes each time so listeners can key an effect on it. */
export interface StockLimitHit {
  at: number;
  product: Product;
  size: Size;
  available: number;
}

interface CartCtx {
  items: CartItem[];
  add: (product: Product, size: Size) => void;
  remove: (id: string) => void;
  setQty: (id: string, qty: number) => void;
  clear: () => void;
  open: boolean;
  setOpen: (v: boolean) => void;
  lastAdded: LastAdded | null;
  /** The most recent add that was stopped because no more bottles are left. */
  stockLimitHit: StockLimitHit | null;
  subtotal: number;
  count: number;
  /** Some line is sold out, out of season or over what is left: checkout is blocked. */
  hasUnavailable: boolean;
  /** Swap in fresh catalogue copies of the products in the cart (stock may have changed). */
  refreshProducts: (products: Product[]) => void;
}

const Ctx = createContext<CartCtx | null>(null);
const STORAGE_KEY = "ms_cart_v2";

export function CartProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<CartItem[]>([]);
  const [open, setOpen] = useState(false);
  const [lastAdded, setLastAdded] = useState<LastAdded | null>(null);
  const [stockLimitHit, setStockLimitHit] = useState<StockLimitHit | null>(null);
  // False until the localStorage load below has run, so the persist effect
  // cannot write an empty basket over a saved one on first render.
  const loadedRef = useRef(false);

  // Hydrate from localStorage on mount (client-only; SSR starts empty).
  useEffect(() => {
    try {
      // A no-JS order was placed and paid for in this browser: the server
      // cleared the cart COOKIE on the redirect, but it cannot reach
      // localStorage. Without this the customer returns from payment and React
      // faithfully restores a basket of juice they have already bought — and
      // rewrites the cart cookie from it, so the next checkout starts dirty.
      // Consume the one-shot flag and start empty instead.
      if (document.cookie.split(";").some((c) => c.trim().startsWith(`${CART_CLEARED_COOKIE}=`))) {
        localStorage.removeItem(STORAGE_KEY);
        document.cookie = `${CART_CLEARED_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`;
        return;
      }
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const saved = JSON.parse(raw) as CartItem[];
        // Stock is judged from the catalogue (refreshProducts swaps in fresh
        // copies), so a saved cart needs no stock flags. An older cart's
        // `preorder` key is ignored.
        setItems(saved);
      }
    } catch {
      /* ignore corrupt cart */
    } finally {
      loadedRef.current = true;
    }
  }, []);

  // Persist to localStorage (rich cart, for this app's own UI) AND mirror the
  // line ids into a cookie so the SERVER can rebuild the basket and render a
  // real checkout form — see lib/cart-cookie.ts.
  //
  // Skipped until the mount load above has run: this effect also fires on the
  // very first render, when `items` is still the empty SSR value, and writing
  // then would blow away the saved basket before we ever read it.
  useEffect(() => {
    if (!loadedRef.current) return;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(items));
    } catch {
      /* ignore quota */
    }
    try {
      document.cookie = serializeCartCookie(
        items.map((i) => ({ variantId: i.variantId, qty: i.qty })),
      );
    } catch {
      /* cookies unavailable — checkout still works once React hydrates */
    }
  }, [items]);

  const add = (product: Product, size: Size) => {
    const variantId = product.variantIds[size];
    if (!variantId) return; // size not sellable
    const id = `${product.id}-${size}`;
    const unitPrice = product.prices[size];
    // Never more than the website can sell (sold out / out of season = 0).
    const inCart = items.find((i) => i.id === id)?.qty ?? 0;
    const available = sizeAvailable(product, size);
    if (inCart + 1 > available) {
      // Say why nothing happened (a sold-out size has no add button at all).
      if (inCart > 0) setStockLimitHit({ at: Date.now(), product, size, available });
      return;
    }
    setItems((prev) => {
      const exist = prev.find((i) => i.id === id);
      if (exist) {
        if (exist.qty + 1 > sizeAvailable(product, size)) return prev;
        return prev.map((i) => (i.id === id ? { ...i, product, qty: exist.qty + 1 } : i));
      }
      return [...prev, { id, product, size, variantId, unitPrice, qty: 1 }];
    });
    track("add_to_cart", {
      currency: CURRENCY,
      value: unitPrice,
      items: [
        {
          item_id: product.id,
          item_name: product.name,
          item_variant: size,
          price: unitPrice,
          quantity: 1,
        },
      ],
    });
    // Adding keeps the customer on the page: the floating cart bubble confirms
    // it. The drawer opens only when they tap the cart.
    setLastAdded({ at: Date.now(), product, size, unitPrice });
  };

  const remove = (id: string) => setItems((p) => p.filter((i) => i.id !== id));
  const setQty = (id: string, qty: number) =>
    setItems((p) =>
      qty <= 0
        ? p.filter((i) => i.id !== id)
        : p.map((i) =>
            i.id === id
              ? { ...i, qty: clampCartQty(i.qty, qty, sizeAvailable(i.product, i.size)) }
              : i,
          ),
    );
  const clear = () => setItems([]);
  const refreshProducts = (products: Product[]) => {
    const byId = new Map(products.map((p) => [p.productId, p]));
    setItems((prev) =>
      prev.map((i) => ({ ...i, product: byId.get(i.product.productId) ?? i.product })),
    );
  };

  const subtotal = items.reduce((s, i) => s + i.unitPrice * i.qty, 0);
  const count = items.reduce((s, i) => s + i.qty, 0);
  const hasUnavailable = items.some((i) => isUnavailableLine(i.product, i.size, i.qty));

  return (
    <Ctx.Provider
      value={{
        items,
        add,
        remove,
        setQty,
        clear,
        open,
        setOpen,
        lastAdded,
        stockLimitHit,
        subtotal,
        count,
        hasUnavailable,
        refreshProducts,
      }}
    >
      {children}
    </Ctx.Provider>
  );
}

export function useCart() {
  const c = useContext(Ctx);
  if (!c) throw new Error("CartProvider missing");
  return c;
}

export const formatNaira = (n: number) => `₦${n.toLocaleString("en-NG")}`;
