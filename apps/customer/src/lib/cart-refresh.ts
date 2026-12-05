// apps/customer/src/lib/cart-refresh.ts
import { useEffect } from "react";
import { useCart } from "@/lib/cart";
import { fetchProducts } from "@/lib/api/server-fns";

/**
 * While `active`, re-read the catalogue once and swap fresh product copies into
 * the cart, so a line that sold out (or went out of season) since it was added
 * shows as such. Runs again whenever the cart goes from empty to non-empty
 * (the saved cart loads after the first render) or `active` turns on.
 * Failures are ignored: the server still checks stock when the order is placed.
 */
export function useRefreshCartStock(active: boolean): void {
  const { items, refreshProducts } = useCart();
  const hasItems = items.length > 0;
  useEffect(() => {
    if (!active || !hasItems) return;
    let alive = true;
    fetchProducts()
      .then((products) => {
        if (alive) refreshProducts(products);
      })
      .catch(() => {
        /* keep the cart as it is */
      });
    return () => {
      alive = false;
    };
    // refreshProducts is a fresh closure each render; it only calls setItems.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, hasItems]);
}
