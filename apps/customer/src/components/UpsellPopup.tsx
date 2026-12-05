import { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { Sparkles, X } from "lucide-react";
import { discountHeadline } from "@ms/shared";
import { useCart, formatNaira, type LastAdded } from "@/lib/cart";
import { markUpsellShown, readShownUpsells, upsellOffer, type UpsellOffer } from "@/lib/discounts";
import { useDiscountRules } from "@/hooks/useDiscountRules";

/**
 * "One more bottle gets you 5% off" (track C upsell).
 *
 * Shows after an add-to-cart that happened while the drawer was closed and
 * left the cart exactly one bottle short of a discount. At most once per rule
 * per browser session, never while the drawer is open. It sits top-centre so
 * it never covers the floating cart bubble at the bottom of the screen.
 */
export function UpsellPopup() {
  const { items, open, add, lastAdded } = useCart();
  const rules = useDiscountRules();
  const [offer, setOffer] = useState<{ offer: UpsellOffer; added: LastAdded } | null>(null);
  const seen = useRef<number | null>(null);

  useEffect(() => {
    if (!lastAdded || seen.current === lastAdded.at) return;
    seen.current = lastAdded.at;
    if (open) return;
    const found = upsellOffer({
      rules,
      lines: items.map((i) => ({ unitPriceNgn: i.unitPrice, quantity: i.qty })),
      addedUnitPriceNgn: lastAdded.unitPrice,
      shownRuleIds: readShownUpsells(),
    });
    if (!found) return;
    markUpsellShown(found.rule.id);
    setOffer({ offer: found, added: lastAdded });
  }, [lastAdded, items, open, rules]);

  // The drawer opening hides the pop-up: the drawer shows its own progress line.
  useEffect(() => {
    if (open) setOffer(null);
  }, [open]);

  const visible = offer !== null && !open;
  return (
    <AnimatePresence>
      {visible && offer && (
        <motion.div
          role="dialog"
          aria-live="polite"
          aria-label="Discount offer"
          initial={{ opacity: 0, y: -16 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -16 }}
          className="fixed inset-x-4 top-4 z-[45] mx-auto max-w-sm rounded-2xl bg-white p-4 text-[color:var(--brand)] shadow-2xl ring-1 ring-black/5"
        >
          <div className="flex items-start gap-3">
            <span className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-[color:var(--brand-orange)]/15 text-[color:var(--brand-orange)]">
              <Sparkles className="h-4 w-4" aria-hidden />
            </span>
            <div className="min-w-0 flex-1">
              <p className="font-semibold leading-snug">
                Add one more bottle to get {discountHeadline(offer.offer.rule)}
              </p>
              <p className="mt-0.5 text-xs opacity-70">
                One more {offer.added.product.name} ({offer.added.size}) saves you{" "}
                {formatNaira(offer.offer.discountNgn)} on this order.
              </p>
              <div className="mt-3 flex gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setOffer(null);
                    add(offer.added.product, offer.added.size);
                  }}
                  className="rounded-full bg-[color:var(--brand)] px-4 py-2 text-xs font-bold text-white hover:opacity-90"
                >
                  Add one more
                </button>
                <button
                  type="button"
                  onClick={() => setOffer(null)}
                  className="rounded-full px-4 py-2 text-xs font-semibold opacity-70 hover:opacity-100"
                >
                  No thanks
                </button>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setOffer(null)}
              aria-label="Close"
              className="opacity-50 hover:opacity-100"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
