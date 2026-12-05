/**
 * Website stock rule (December 2026): an online order the shop could not
 * cover on its own is accepted when the factory has the bottles. It is saved
 * with is_preorder = true and holds no shop stock; staff move bottles from
 * the factory, then fulfil it through the existing pre-order queue (which
 * deducts the shop's stock at that moment).
 */
export const FACTORY_NOTE = "Shop is short. Bring bottles from the factory before fulfilling.";

/**
 * Track D: an accepted pre-order request is also saved with is_preorder =
 * true, but nothing was there to sell: staff agreed to make or source it.
 */
export const PREORDER_REQUEST_NOTE =
  "Accepted pre-order request. Make or source these bottles for the delivery date, then fulfil it from Preorders.";

const OPEN = new Set(["confirmed", "paid"]);

/**
 * The note to show on an online order, or null. Only while the order is live
 * and not yet produced: once fulfilled the bottles have been taken.
 */
export function factoryNote(o: {
  channel: string;
  isPreorder?: boolean | null;
  isPreorderRequest?: boolean | null | undefined;
  producedAt?: string | null;
  status: string;
}): string | null {
  if (o.channel !== "online" || !o.isPreorder || o.producedAt) return null;
  if (!OPEN.has(o.status)) return null;
  return o.isPreorderRequest ? PREORDER_REQUEST_NOTE : FACTORY_NOTE;
}
