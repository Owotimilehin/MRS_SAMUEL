/**
 * GA4 conversion tracking (SEO roadmap task F5).
 *
 * Nothing loads and nothing is sent until GA_MEASUREMENT_ID is set. The ID is
 * public (it appears in every page's HTML), so it lives here, not in a secret.
 *
 * Events: add_to_cart, begin_checkout, add_shipping_info, add_payment_info,
 * purchase, whatsapp_click, phone_click,
 * generate_lead (quote/enquiry forms).
 * Privacy: params carry only product ids/names, sizes, amounts in NGN, the
 * order number and the page path. Never a phone number, name, email or address.
 */

/** GA4 web stream "Mrs Samuel's Kitchen website" (owner, 24 Nov 2026). */
export const GA_MEASUREMENT_ID = "G-CDQFRG2K0M";

export const CURRENCY = "NGN";

type Params = Record<string, string | number | boolean | object[] | undefined>;

declare global {
  interface Window {
    dataLayer?: unknown[];
    gtag?: (...args: unknown[]) => void;
  }
}

export function analyticsEnabled(id: string = GA_MEASUREMENT_ID): boolean {
  return /^G-[A-Z0-9]{4,}$/.test(id);
}

/** <head> scripts for the root route: the gtag loader plus its init snippet. */
export function gaHeadScripts(
  id: string = GA_MEASUREMENT_ID,
): { src?: string; async?: boolean; children?: string }[] {
  if (!analyticsEnabled(id)) return [];
  return [
    { src: `https://www.googletagmanager.com/gtag/js?id=${id}`, async: true },
    {
      children: `window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments);}window.gtag=gtag;gtag('js',new Date());gtag('config','${id}');`,
    },
  ];
}

/** Send one GA4 event. A no-op on the server, without an ID, or if gtag is blocked. */
export function track(event: string, params: Params = {}): void {
  if (typeof window === "undefined" || !analyticsEnabled()) return;
  try {
    window.gtag?.("event", event, params);
  } catch {
    // Analytics must never break the shop.
  }
}

/** Classify a link a shopper clicked: WhatsApp, a phone call, or neither. */
export function contactKind(
  href: string | null | undefined,
): "whatsapp_click" | "phone_click" | null {
  if (!href) return null;
  const h = href.trim().toLowerCase();
  if (h.startsWith("tel:")) return "phone_click";
  if (
    /^(https?:)?\/\/(wa\.me|api\.whatsapp\.com|chat\.whatsapp\.com|wa\.link)\//.test(h) ||
    h.startsWith("whatsapp:")
  )
    return "whatsapp_click";
  return null;
}

/**
 * One document-level listener for WhatsApp and phone links, so every such
 * link on the site is tracked without editing each component. Sends only
 * where on the site the tap happened, never the number. Returns a cleanup.
 */
export function installContactClickTracking(): () => void {
  if (typeof document === "undefined") return () => {};
  const onClick = (e: MouseEvent) => {
    const a = (e.target as Element | null)?.closest?.("a[href]");
    const kind = contactKind(a?.getAttribute("href"));
    if (kind) track(kind, { page_path: window.location.pathname });
  };
  document.addEventListener("click", onClick, { capture: true });
  return () => document.removeEventListener("click", onClick, { capture: true });
}

/** One basket line, shaped as a GA4 ecommerce item. */
export interface GaItem {
  item_id: string;
  item_name: string;
  item_variant?: string;
  price: number;
  quantity: number;
}

/**
 * GA4 checkout steps 2 and 3. The checkout is one page, so `add_shipping_info`
 * fires when the details pass validation and the order is sent, and
 * `add_payment_info` fires just before the redirect to OPay.
 */
export function trackCheckoutStep(
  event: "add_shipping_info" | "add_payment_info",
  valueNgn: number,
  items: GaItem[],
  extra: { shipping_tier?: string; payment_type?: string } = {},
): void {
  track(event, { currency: CURRENCY, value: valueNgn, items, ...extra });
}

/** Fire `purchase` once per order per browser, even across page reloads. */
export function trackPurchaseOnce(
  orderNumber: string,
  valueNgn: number,
  items: GaItem[] = [],
): void {
  if (typeof window === "undefined" || !analyticsEnabled()) return;
  const key = `ms_ga_purchase_${orderNumber}`;
  try {
    if (window.localStorage.getItem(key)) return;
    window.localStorage.setItem(key, "1");
  } catch {
    // Storage blocked: still send; GA dedupes purchases by transaction_id.
  }
  track("purchase", { transaction_id: orderNumber, value: valueNgn, currency: CURRENCY, items });
}

/** Params for `generate_lead`: which form and which page. Never the name or phone typed in. */
export function leadParams(
  enquiryType: string,
  leadSource: string,
  pagePath: string,
): { enquiry_type: string; lead_source: string; page_path: string } {
  return { enquiry_type: enquiryType, lead_source: leadSource, page_path: pagePath };
}

const leadsSent = new Set<string>();

/**
 * Fire `generate_lead` at most once per form per page load, after the
 * enquiry was recorded. Returns true when the event was sent (or would have
 * been, with analytics off), false for a repeat.
 */
export function trackLeadOnce(enquiryType: string, leadSource: string, pagePath: string): boolean {
  const key = `${leadSource}|${pagePath}`;
  if (leadsSent.has(key)) return false;
  leadsSent.add(key);
  track("generate_lead", leadParams(enquiryType, leadSource, pagePath));
  return true;
}

/** Test hook. */
export function resetLeadTracking(): void {
  leadsSent.clear();
}

/**
 * The GA4 client id and session id from the browser's GA cookies, so the
 * server can send `purchase` (Measurement Protocol) as the same visitor and
 * session. Without them a server-side sale loses its traffic source, and GA
 * cannot dedupe it against the browser's own `purchase`.
 *
 * `_ga` = "GA1.1.<random>.<timestamp>" → client id "<random>.<timestamp>".
 * `_ga_<ID>` = "GS1.1.<sessionId>.…" (older) or "GS2.1.s<sessionId>$o…" (newer).
 */
export function parseGaIds(
  cookieHeader: string,
  id: string = GA_MEASUREMENT_ID,
): { ga_client_id?: string; ga_session_id?: string } {
  const jar = new Map<string, string>();
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0) jar.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
  }
  const out: { ga_client_id?: string; ga_session_id?: string } = {};
  const ga = jar.get("_ga")?.match(/^GA\d\.\d+\.(\d+\.\d+)$/);
  if (ga) out.ga_client_id = ga[1];
  const sess = jar.get(`_ga_${id.replace(/^G-/, "")}`);
  const m = sess?.match(/^GS\d\.\d+\.s?(\d+)/);
  if (m) out.ga_session_id = m[1];
  return out;
}

/** parseGaIds for the current page; empty on the server or when blocked. */
export function currentGaIds(): { ga_client_id?: string; ga_session_id?: string } {
  if (typeof document === "undefined") return {};
  try {
    return parseGaIds(document.cookie);
  } catch {
    return {};
  }
}
