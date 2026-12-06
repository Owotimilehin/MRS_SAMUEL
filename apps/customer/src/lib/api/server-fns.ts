// apps/customer/src/lib/api/server-fns.ts
import { createServerFn } from "@tanstack/react-start";
import { getCookie } from "@tanstack/react-start/server";
import { notFound } from "@tanstack/react-router";
import { apiFetch, ApiError } from "./client";
import { CART_COOKIE_NAME, decodeCartCookie } from "@/lib/cart-cookie";
import { resolveCart, EMPTY_CART, type ResolvedCart } from "@/lib/checkout-cart";
import {
  toUiProduct, toUiPostSummary, toUiPost, toUiBundle,
  type Product, type BlogPostSummary, type BlogPost, type Bundle,
} from "./mappers";
import type {
  ApiProduct, ApiBranch, ApiBlogSummary, ApiBlogPost, ApiBundle,
  ApiQuote, ApiPlacedOrder, ApiOrderTracking, ApiDiscountRule, ApiPreorderRequestPlaced,
} from "./types";
import type { CheckoutLogPayload } from "@/lib/checkout-log";
import type { BannerConfig } from "@/lib/banner";

// ---------- Catalog ----------
export const fetchProducts = createServerFn({ method: "GET" }).handler(async (): Promise<Product[]> => {
  const rows = await apiFetch<ApiProduct[]>("/v1/public/catalog/products");
  return rows.map(toUiProduct);
});

export const fetchProductBySlug = createServerFn({ method: "GET" })
  .validator((slug: string) => slug)
  .handler(async ({ data: slug }): Promise<Product> => {
    try {
      const row = await apiFetch<ApiProduct>(`/v1/public/catalog/products/${encodeURIComponent(slug)}`);
      return toUiProduct(row);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) throw notFound();
      throw err;
    }
  });

export const fetchBranches = createServerFn({ method: "GET" }).handler(async (): Promise<ApiBranch[]> => {
  return apiFetch<ApiBranch[]>("/v1/public/catalog/branches");
});

// ---------- Instagram ----------
export interface IgPost {
  id: string;
  imageUrl: string;
  permalink: string;
  caption: string;
  isVideo: boolean;
  timestamp: string;
}

/** Latest @Mrs_samuelfruitjuice posts. Empty on any failure so pages
 *  fall back to the static tiles instead of breaking. */
export const fetchInstagramFeed = createServerFn({ method: "GET" }).handler(async (): Promise<IgPost[]> => {
  // The home page waits on this, so cap it: no Instagram beats a slow page.
  const timeout = new Promise<IgPost[]>((resolve) => setTimeout(() => resolve([]), 2500));
  const feed = apiFetch<IgPost[]>("/v1/public/instagram/feed")
    .then((rows) => (Array.isArray(rows) ? rows.filter((p) => p?.imageUrl && p?.permalink) : []))
    .catch(() => [] as IgPost[]);
  return Promise.race([feed, timeout]);
});

// Rebuild the customer's basket on the SERVER from the ms_cart cookie, so
// /checkout can render a real form + summary in its SSR HTML instead of the
// "Your basket is empty" screen it used to emit for everyone. This is what
// lets the Place order button work before (and without) React hydrating.
export const fetchCheckoutCart = createServerFn({ method: "GET" }).handler(
  async (): Promise<ResolvedCart> => {
    const lines = decodeCartCookie(getCookie(CART_COOKIE_NAME));
    if (lines.length === 0) return EMPTY_CART;
    const products = await apiFetch<ApiProduct[]>("/v1/public/catalog/products");
    return resolveCart(lines, products);
  },
);

// ---------- Blog ----------
export const fetchBlogPosts = createServerFn({ method: "GET" }).handler(async (): Promise<BlogPostSummary[]> => {
  const rows = await apiFetch<ApiBlogSummary[]>("/v1/public/blog");
  return rows.map(toUiPostSummary);
});

export const fetchBlogPost = createServerFn({ method: "GET" })
  .validator((slug: string) => slug)
  .handler(async ({ data: slug }): Promise<BlogPost> => {
    try {
      const row = await apiFetch<ApiBlogPost>(`/v1/public/blog/${encodeURIComponent(slug)}`);
      return toUiPost(row);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) throw notFound();
      throw err;
    }
  });

// ---------- Bundles ----------
export const fetchBundles = createServerFn({ method: "GET" }).handler(async (): Promise<Bundle[]> => {
  const rows = await apiFetch<ApiBundle[]>("/v1/public/catalog/bundles");
  return rows.map(toUiBundle);
});


// ---------- Discounts ----------
// Live website discounts, for display. Empty on any failure or after 2.5s: a
// missing discount line must never block the cart or checkout (the server
// still prices the order with the real rules).
export const fetchDiscounts = createServerFn({ method: "GET" }).handler(async (): Promise<ApiDiscountRule[]> => {
  const timeout = new Promise<ApiDiscountRule[]>((resolve) => setTimeout(() => resolve([]), 2500));
  const rules = apiFetch<ApiDiscountRule[]>("/v1/public/discounts")
    .then((rows) => (Array.isArray(rows) ? rows : []))
    .catch(() => [] as ApiDiscountRule[]);
  return Promise.race([rules, timeout]);
});

// ---------- Banner ----------
export const fetchBanner = createServerFn({ method: "GET" }).handler(async (): Promise<BannerConfig> => {
  try {
    const cfg = await apiFetch<BannerConfig>("/v1/public/settings/banner");
    return { enabled: Boolean(cfg.enabled), message: typeof cfg.message === "string" ? cfg.message : "" };
  } catch {
    // Banner is decorative — never block the homepage on it.
    return { enabled: false, message: "" };
  }
});

// ---------- Checkout writes ----------
export interface QuoteInput {
  branch_id: string;
  dropoff_address: string;
  delivery_state?: string;
}
export const requestQuote = createServerFn({ method: "POST" })
  .validator((d: QuoteInput) => d)
  .handler(async ({ data }): Promise<ApiQuote> => {
    try {
      return await apiFetch<ApiQuote>("/v1/public/orders/quote", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(data),
      });
    } catch (err) {
      // Preserve the API's structured error across the RPC boundary so the
      // checkout can show the precise reason a quote failed.
      if (err instanceof ApiError) throw new Error(err.serialize());
      throw err;
    }
  });

export interface PlaceOrderInput {
  branch_id: string;
  delivery_fee_ngn: number;
  delivery_quote_id?: string;
  delivery_state?: string;
  scheduled_delivery_at?: string;
  delivery_window?: "morning" | "afternoon" | "evening";
  customer: { name: string; phone: string; email?: string; alt_phone?: string; address: string };
  items: Array<{ variant_id: string; quantity: number }>;
  notes?: string;
  turnstile_token?: string;
  idempotency_key: string;
}
export const placeOrder = createServerFn({ method: "POST" })
  .validator((d: PlaceOrderInput) => d)
  .handler(async ({ data }): Promise<ApiPlacedOrder> => {
    const { idempotency_key, ...body } = data;
    try {
      return await apiFetch<ApiPlacedOrder>("/v1/public/orders", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": idempotency_key },
        body: JSON.stringify(body),
      });
    } catch (err) {
      // Preserve the API's structured error (code/status) across the RPC
      // boundary so the checkout UI can surface precise messages — e.g.
      // "insufficient stock" or the idempotency replay codes — instead of a
      // generic failure. The prototype is otherwise stripped on the client.
      if (err instanceof ApiError) throw new Error(err.serialize());
      throw err;
    }
  });

// ---------- Pre-order requests (track D) ----------
export interface PreorderRequestInput {
  items: Array<{ variant_id: string; quantity: number }>;
  customer: { name: string; phone: string; email?: string; address: string };
  delivery_state?: string;
  wanted_date: string;
  notes?: string;
  turnstile_token?: string;
  idempotency_key: string;
}
export const sendPreorderRequest = createServerFn({ method: "POST" })
  .validator((d: PreorderRequestInput) => d)
  .handler(async ({ data }): Promise<ApiPreorderRequestPlaced> => {
    const { idempotency_key, ...body } = data;
    try {
      return await apiFetch<ApiPreorderRequestPlaced>("/v1/public/preorder-requests", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": idempotency_key },
        body: JSON.stringify(body),
      });
    } catch (err) {
      // Keep the API's plain-English message across the RPC boundary.
      if (err instanceof ApiError) throw new Error(err.serialize());
      throw err;
    }
  });

export const trackOrder = createServerFn({ method: "GET" })
  .validator((d: { orderNumber: string; phone: string }) => d)
  .handler(async ({ data }): Promise<ApiOrderTracking> => {
    try {
      return await apiFetch<ApiOrderTracking>(
        `/v1/public/orders/${encodeURIComponent(data.orderNumber)}?phone=${encodeURIComponent(data.phone)}`,
      );
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) throw notFound();
      throw err;
    }
  });

// Mint a fresh OPay cashier session to resume an abandoned OPay order. The
// order's phone gates the request (same check as tracking). Returns the URL to
// redirect the browser to.
export const resumeOpayOrder = createServerFn({ method: "POST" })
  .validator((d: { orderNumber: string; phone: string }) => d)
  .handler(async ({ data }): Promise<{ redirect_url: string }> => {
    return await apiFetch<{ redirect_url: string }>(
      `/v1/public/orders/${encodeURIComponent(data.orderNumber)}/opay-session?phone=${encodeURIComponent(data.phone)}`,
      { method: "POST" },
    );
  });

// ---------- Contact + enquiry leads ----------
export const sendContactMessage = createServerFn({ method: "POST" })
  .validator((d: { name: string; email: string; phone?: string; subject: string; message: string; turnstile_token?: string }) => d)
  .handler(async ({ data }): Promise<{ ok: true }> => {
    await apiFetch("/v1/public/contact", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(data),
    });
    return { ok: true };
  });

// ---------- Diagnostic: checkout attempt log ----------
// Fire-and-forget log of each checkout stage. Swallows all errors — diagnostic
// logging must never affect the customer's ability to order.
export const logCheckoutAttempt = createServerFn({ method: "POST" })
  .validator((d: CheckoutLogPayload) => d)
  .handler(async ({ data }): Promise<null> => {
    try {
      await apiFetch("/v1/public/telemetry/checkout", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(data),
      });
    } catch {
      /* never break checkout on logging */
    }
    return null;
  });

/**
 * Record an enquiry from a service page or the stockists form.
 *
 * The page sends the visitor to WhatsApp regardless; this only writes the row so
 * the owner's inbox has a record. Swallows errors for the same reason the
 * checkout log does — a failed write must never block the hand-off.
 */
/** Enquiry kinds the API accepts (apps/api/src/routes/public-enquiries.ts). */
export const ENQUIRY_TYPES = ["white_label", "bulk_order", "events", "corporate", "gifts", "stockist"] as const;
export type EnquiryType = (typeof ENQUIRY_TYPES)[number];

export const submitEnquiry = createServerFn({ method: "POST" })
  .validator((d: { name: string; phone: string; enquiry_type: EnquiryType }) => d)
  .handler(async ({ data }): Promise<{ ok: boolean }> => {
    try {
      await apiFetch("/v1/public/enquiries", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(data),
      });
      return { ok: true };
    } catch {
      /* the WhatsApp hand-off is the real path; never block it */
      return { ok: false };
    }
  });
