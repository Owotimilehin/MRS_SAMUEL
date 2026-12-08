import { useEffect, useMemo, useRef, useState } from "react";
import { track, trackCheckoutStep, currentGaIds, CURRENCY, type GaItem } from "@/lib/analytics";
import { createFileRoute, Link } from "@tanstack/react-router";
import { AnimatePresence, motion } from "framer-motion";
import {
  ArrowLeft, Check, Lock, Truck, ShoppingBag, AlertCircle, Loader2, CalendarClock,
} from "lucide-react";
import { SiteShell } from "@/components/SiteShell";
import { RedirectingOverlay } from "@/components/RedirectingOverlay";
import { useCart, formatNaira } from "@/lib/cart";
import { DELIVERY_FEE_PENDING, TOTAL_JUICE_ONLY } from "@/lib/delivery-copy";
import { useRefreshCartStock } from "@/lib/cart-refresh";
import { cartLineProblem, cartLineProblemText, sizeAvailable } from "@/lib/stock-rule";
import { fetchBranches, fetchCheckoutCart, fetchDiscounts, fetchProducts, requestQuote, placeOrder as placeOrderFn, logCheckoutAttempt } from "@/lib/api/server-fns";
import { priceWebsiteCart } from "@/lib/discounts";
import {
  CHECKOUT_POST_PATH,
  CART_ITEM_FIELD,
  BRANCH_FIELD,
  validNgPhone,
} from "@/lib/checkout-post";
import { buildCheckoutLogPayload, type CheckoutStage } from "@/lib/checkout-log";
import { safeRandomUuid } from "@/lib/uuid";
import { asApiError } from "@/lib/api/client";
import type { ApiDeliveryOption, ApiPlacedOrder } from "@/lib/api/types";
import { NIGERIA_STATES, normalizeState } from "@/lib/nigeria-states";
import { scheduledIso, orderSchedule, type DeliveryWindow } from "@/lib/schedule";
import { isImmediateSchedule } from "@/lib/availability-label";
import { LIVE_COURIER_QUOTES } from "@/lib/flags";
import type { Size } from "@/lib/visuals";
import { webpSrc } from "@/lib/media";

export const Route = createFileRoute("/checkout")({
  head: () => ({
    meta: [
      { title: "Checkout — Mrs. Samuel Fruit Juice" },
      // Utility page: keep it out of search results.
      { name: "robots", content: "noindex, nofollow" },
      { name: "description", content: "Complete your Mrs. Samuel juice order. Lagos delivery now or scheduled; nationwide arranged separately. Pay securely online." },
    ],
  }),
  // Rebuild the basket on the server (from the ms_cart cookie) alongside
  // branches, so the checkout SSRs a real form + summary instead of the
  // empty-basket screen — the button works before React hydrates.
  loader: async () => {
    const [branches, cart, discountRules] = await Promise.all([fetchBranches(), fetchCheckoutCart(), fetchDiscounts()]);
    return { branches, cart, discountRules };
  },
  // `e` carries the outcome of a no-JS POST that bounced back (missing fields,
  // stock conflict, …) so the page can show why. A CODE only, never a message:
  // echoing server text from the query string let anyone hand a customer a link
  // that rendered words of their choosing inside our branding.
  validateSearch: (s: Record<string, unknown>): { e?: string } => ({
    e: typeof s.e === "string" ? s.e : undefined,
  }),
  component: Page,
});

/** Map a no-JS bounce-back code to a fixed, first-party message. */
function postErrorMessage(code: string | undefined): string | null {
  switch (code) {
    case undefined:
      return null;
    case "empty":
      return "Your cart is empty. Add a juice and try again.";
    case "fields":
      return "Please add your full name, a valid phone number and delivery address, then place your order again.";
    case "stock":
      return "A juice in your cart has just sold out or has fewer bottles left. Remove it or lower the quantity, then try again.";
    case "season":
      return "A juice in your cart is out of season. Remove it, then try again.";
    case "branch":
      return "Online ordering is temporarily unavailable. Please try again shortly or order on WhatsApp.";
    case "closed":
      return "This order was already completed or has expired. Please start a new order.";
    default:
      return "Something went wrong placing your order. Please try again.";
  }
}

function todayLagos(): string {
  // YYYY-MM-DD for "today" in Lagos (UTC+1).
  return new Date(Date.now() + 60 * 60 * 1000).toISOString().slice(0, 10);
}

/** Parse the numeric ml value from a Size string like "650ml" → 650. */
function sizeToMl(size: Size): number {
  return parseInt(size, 10);
}

/** Format a YYYY-MM-DD date string as "Monday, 30 June 2026" (Lagos locale). */
function formatDeliveryDate(dateStr: string): string {
  // dateStr is already Lagos date; parse at noon Lagos time to avoid TZ shifts.
  const d = new Date(`${dateStr}T12:00:00+01:00`);
  return d.toLocaleDateString("en-NG", {
    weekday: "long", day: "numeric", month: "long", year: "numeric",
    timeZone: "Africa/Lagos",
  });
}

function Page() {
  const { branches, cart, discountRules } = Route.useLoaderData();
  const search = Route.useSearch();
  const { items, subtotal, clear, hasUnavailable, refreshProducts } = useCart();
  // Re-read stock once the saved cart is loaded, so a juice that sold out
  // since it was added shows here before the customer pays.
  useRefreshCartStock(true);
  // Display only: the server prices the order again when it is placed.
  const clientDiscount = priceWebsiteCart(
    discountRules,
    items.map((i) => ({ unitPriceNgn: i.unitPrice, quantity: i.qty })),
  ).discountNgn;
  const gaItems = (): GaItem[] =>
    items.map((i) => ({ item_id: i.product.id, item_name: i.product.name, item_variant: i.size, price: i.unitPrice, quantity: i.qty }));
  // GA4 begin_checkout (SEO F5): once per visit to this page, once the basket is known.
  const checkoutTracked = useRef(false);
  useEffect(() => {
    if (checkoutTracked.current || items.length === 0) return;
    checkoutTracked.current = true;
    track("begin_checkout", {
      currency: CURRENCY,
      value: subtotal - clientDiscount,
      items: gaItems(),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, subtotal]);
  // Route to the owner-selected online-fulfilment branch; fall back to the first
  // active branch when none is flagged (preserves prior behaviour).
  const branchId = (branches.find((b) => b.is_online_default) ?? branches[0])?.id ?? null;

  // Unified basket view for rendering. Before React hydrates (and with JS off
  // entirely) the client cart is empty, so we render from the SERVER cart the
  // loader rebuilt from the cookie; once hydrated we use the client cart, which
  // mirrors the same cookie so the two agree and there is no flash. This is
  // what lets the summary + form SSR with real content.
  const serverLines = cart.lines.map((l) => ({
    key: l.variantId,
    name: l.name,
    size: l.size,
    qty: l.qty,
    image: l.image,
    unitPrice: l.unitPriceNgn,
    stock: l.available,
    problem: l.unavailable
      ? l.available === 0
        ? "Sold out. Remove it to check out."
        : `Only ${l.available} left. Lower the quantity to check out.`
      : null,
  }));
  const clientLines = items.map((it) => ({
    key: it.id,
    name: it.product.name,
    size: it.size,
    qty: it.qty,
    image: it.product.image,
    unitPrice: it.unitPrice,
    stock: sizeAvailable(it.product, it.size),
    problem: (() => {
      const pr = cartLineProblem(it.product, it.size, it.qty);
      return pr ? cartLineProblemText(pr) : null;
    })(),
  }));

  // --- form ---
  const [form, setForm] = useState({
    name: "", phone: "", email: "", altPhone: "", address: "", notes: "",
    state: "Lagos" as string,
    date: todayLagos(),
  });
  const set = <K extends keyof typeof form>(k: K, v: (typeof form)[K]) => setForm((p) => ({ ...p, [k]: v }));

  const outsideLagos = normalizeState(form.state) !== "Lagos";

  // --- compute delivery schedule from cart lines ---
  // Every line the website accepts is sold as in stock (the bottles are in the
  // online shop or at the factory), same as the server's schedule.
  const lineKinds = useMemo(
    () => items.map((i) => ({ sizeMl: sizeToMl(i.size), inStock: true })),
    [items],
  );
  const sched = useMemo(() => orderSchedule(new Date(), lineKinds), [lineKinds]);
  // Same-day in-stock orders CAN go out today ASAP. The customer still chooses
  // between that and scheduling a later date below.
  const immediate = useMemo(() => isImmediateSchedule(sched), [sched]);

  // Timing mode: dispatch now ("asap") or a customer-picked date ("schedule").
  // ASAP is only available when same-day delivery is actually feasible.
  const [mode, setMode] = useState<"asap" | "schedule">(immediate ? "asap" : "schedule");
  useEffect(() => {
    // When same-day is no longer feasible (too late today), force scheduling.
    // When it becomes feasible again, leave the customer's choice be.
    if (!immediate) setMode("schedule");
  }, [immediate]);

  // The earliest date the customer may schedule (the schedule "floor"), and the
  // 3-month horizon — both as Lagos YYYY-MM-DD for the native date input.
  const minDate = sched.date;
  const maxDate = useMemo(() => {
    const [y, m, d] = todayLagos().split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1 + 3, d));
    return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}-${String(dt.getUTCDate()).padStart(2, "0")}`;
  }, []);

  // Chosen schedule date; never earlier than the floor.
  const [scheduleDate, setScheduleDate] = useState<string>(sched.date);
  useEffect(() => {
    setScheduleDate((d) => (d < sched.date ? sched.date : d));
  }, [sched.date]);

  // Window options for the chosen date: the floor date keeps the schedule's own
  // constraints (fixed window, or the windows still selectable today); any later
  // day offers all three windows.
  const onFloorDate = scheduleDate === sched.date;
  const fixedWindow = onFloorDate ? sched.fixedWindow : undefined;
  const selectableWindows: DeliveryWindow[] = onFloorDate
    ? (sched.fixedWindow ? [] : sched.selectableWindows)
    : (["morning", "afternoon", "evening"] as DeliveryWindow[]);

  // Chosen window: start from first selectable, or the fixed window.
  const [selectedWindow, setSelectedWindow] = useState<DeliveryWindow>(
    () => sched.fixedWindow ?? sched.selectableWindows[0] ?? "afternoon",
  );
  // Keep the window valid for the chosen date/schedule.
  useEffect(() => {
    if (fixedWindow) {
      setSelectedWindow(fixedWindow);
    } else if (!selectableWindows.includes(selectedWindow)) {
      setSelectedWindow(selectableWindows[0] ?? "afternoon");
    }
    // fixedWindow/selectableWindows derive from scheduleDate + sched.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scheduleDate, sched, selectedWindow]);

  // The window we'll actually send: a fixed window wins, else the picked one.
  const chosenWindow = fixedWindow ?? selectedWindow;

  // --- live delivery quote (Lagos + now only) ---
  const [quoting, setQuoting] = useState(false);
  const [options, setOptions] = useState<ApiDeliveryOption[]>([]);
  const [quoteNotice, setQuoteNotice] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const wantQuote =
    LIVE_COURIER_QUOTES && !outsideLagos && form.address.trim().length >= 5 && !!branchId;

  useEffect(() => {
    if (!wantQuote) {
      setOptions([]); setQuoteNotice(null); setSelectedId(null); setQuoting(false);
      return;
    }
    let alive = true;
    setQuoting(true);
    const t = setTimeout(() => {
      requestQuote({ data: { branch_id: branchId as string, dropoff_address: form.address, delivery_state: normalizeState(form.state) } })
        .then((q) => {
          if (!alive) return;
          setOptions(q.options);
          setQuoteNotice(q.options.length === 0 ? (q.notice ?? "We'll contact you with your delivery fee after you order.") : null);
          setSelectedId(q.options[0]?.id ?? null);
        })
        .catch((e: unknown) => {
          if (!alive) return;
          setOptions([]); setSelectedId(null);
          const qErr = asApiError(e);
          setQuoteNotice(qErr ? qErr.message : "We'll contact you with your delivery fee after you order.");
        })
        .finally(() => { if (alive) setQuoting(false); });
    }, 600);
    return () => { alive = false; clearTimeout(t); };
  }, [wantQuote, branchId, form.address, form.state]);

  const selectedOption = options.find((o) => o.id === selectedId) ?? null;
  const deliveryFee =
    !LIVE_COURIER_QUOTES || outsideLagos ? 0 : (selectedOption?.fee_ngn ?? 0);
  const total = subtotal - clientDiscount + deliveryFee;

  // --- placing the order ---
  const [placing, setPlacing] = useState(false);
  const [placeError, setPlaceError] = useState<string | null>(null);
  // When set, we're handing off to OPay's hosted cashier — mounts the full-screen
  // redirect overlay (with a flaky-network manual link) while navigation happens.
  const [redirectTo, setRedirectTo] = useState<{ url: string; trackUrl: string } | null>(null);
  const idemRef = useRef<string>("");

  // Tracks whether React has taken over. The checkout button is a REAL
  // <button type="submit"> inside a <form method="POST" action="/checkout/place">,
  // so a tap works before this ever flips true (and with JS disabled entirely):
  // the browser posts to the server, which creates the order and redirects to
  // payment. There is no pre-hydration dead tap to guard against any more. We
  // still track hydration so the JS path can take over the submit for the richer
  // flow (OPay redirect overlay, scheduling, inline validation).
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => {
    setHydrated(true);
  }, []);

  // The basket we render + validate against: server cart until hydrated, client
  // cart after. Both derive from the same cookie so they match.
  const lines = hydrated ? clientLines : serverLines;
  const subtotalDisplay = hydrated ? subtotal : cart.subtotalNgn;
  // Priced from the same lines the summary shows, so the no-JS page agrees too.
  const discountDisplay = priceWebsiteCart(
    discountRules,
    lines.map((l) => ({ unitPriceNgn: l.unitPrice, quantity: l.qty })),
  );
  const totalDisplay = subtotalDisplay - discountDisplay.discountNgn + deliveryFee;
  const postError = postErrorMessage(search.e);
  // Lines whose variant is no longer sellable were dropped when the server
  // rebuilt the basket. Say so — otherwise the basket just silently shrinks.
  const droppedCount = hydrated ? 0 : cart.droppedVariantIds.length;
  // A sold-out, out-of-season or over-quantity line blocks the order (the
  // server would refuse it anyway). Server cart before hydration, so the
  // no-JavaScript form follows the same rule.
  const blockedByStock = hydrated ? hasUnavailable : cart.hasUnavailable;

  // Schedule is always valid — orderSchedule already rolls forward off-hours/past windows.
  const scheduleValid = true;
  const orderItems = useMemo(
    () => items.map((i) => ({ variant_id: i.variantId, quantity: i.qty })),
    [items],
  );
  // Required fields the customer must supply before we can place the order.
  // Returned as friendly labels so we can show exactly what's missing.
  function missingFields(): string[] {
    const missing: string[] = [];
    if (form.name.trim() === "") missing.push("your full name");
    if (!validNgPhone(form.phone)) missing.push("a valid phone number");
    if (form.address.trim().length < 3) missing.push("your delivery address");
    return missing;
  }

  // The submit button is live whenever an order could be attempted — no
  // hydration requirement, because it is a native form submit that the server
  // handles. Only a genuinely busy/blocked state disables it.
  const canPlace =
    lines.length > 0 && !!branchId && scheduleValid && !placing && !quoting && !blockedByStock;

  // Fire-and-forget diagnostic log of each checkout stage (delivery details,
  // error, response). Wrapped so logging can never break the order.
  function logStage(
    stage: CheckoutStage,
    extra?: { orderNumber?: string; errorMessage?: string; response?: Record<string, unknown> },
  ) {
    try {
      const payload = buildCheckoutLogPayload({
        attemptId: idemRef.current || "no-attempt",
        stage,
        form: {
          name: form.name,
          phone: form.phone,
          email: form.email,
          address: form.address,
          state: form.state,
        },
        items: items.map((it) => ({
          variantId: it.variantId,
          name: it.product.name,
          size: it.size,
          qty: it.qty,
        })),
        total,
        deliveryWindow: chosenWindow,
        ...extra,
      });
      void logCheckoutAttempt({ data: payload });
    } catch {
      /* never break checkout on logging */
    }
  }

  /**
   * Hand the (already-created) order to OPay's hosted cashier.
   *
   * A full-page redirect, so there is no popup that can fail to open, be
   * blocked, or silently swallow an error. The customer returns to the tracking
   * page (OPay's returnUrl), which re-verifies payment server-side on view; the
   * webhook and the reconcile sweep confirm it independently either way.
   */
  async function proceedToPayment(order: ApiPlacedOrder) {
    const phone = form.phone.replace(/[s-]/g, "");
    // Stash phone + placedAt so the tracking page AND the site-wide ongoing-
    // order banner can read the order back after payment (placedAt bounds the
    // banner's 48h self-prune).
    try {
      localStorage.setItem(
        `ms_track_${order.order_number}`,
        JSON.stringify({ phone, placedAt: new Date().toISOString() }),
      );
    } catch {
      /* ignore storage failures */
    }
    const trackUrl = `/order/${order.order_number}?paid=1`;
    // No payment URL means the order was saved but OPay could not be reached.
    // Never ask the customer to place it again (that would be a second order):
    // take them to the order's page, where "Complete payment" opens a fresh
    // OPay session.
    const url = order.payment.redirect_url ?? `/order/${order.order_number}?await_payment=1`;

    // Clear the basket before leaving (the order owns the items now). Mount the
    // redirect overlay FIRST so the tap gets instant feedback and — if
    // navigation stalls on a flaky network — a manual "Continue to payment"
    // link appears; assign location.href on the next tick so the overlay paints
    // before the navigation freezes the page.
    // The GA ids ride on this log row so the worker can send the server-side
    // purchase as the same visitor and session (apps/worker/src/ga4.ts).
    logStage("payment_redirect", { orderNumber: order.order_number, response: currentGaIds() });
    // GA4 step 3: sent before the basket is cleared and before leaving for OPay.
    if (order.payment.redirect_url) {
      trackCheckoutStep("add_payment_info", order.total_ngn, gaItems(), { payment_type: "opay" });
    }
    clear();
    setRedirectTo({ url, trackUrl });
    setTimeout(() => { window.location.href = url; }, 50);
  }

  async function submit(retry = false) {
    if (!branchId || items.length === 0) return;
    // Validate required fields up front and tell the customer exactly what's
    // missing, instead of leaving the button quietly disabled.
    const missing = missingFields();
    if (missing.length > 0) {
      const list =
        missing.length === 1
          ? missing[0]
          : `${missing.slice(0, -1).join(", ")} and ${missing[missing.length - 1]}`;
      const message = `Please add ${list} before placing your order.`;
      // Generate an attempt id even for a rejected press so it's logged distinctly.
      if (!idemRef.current) idemRef.current = safeRandomUuid();
      logStage("validation_failed", { errorMessage: message });
      setPlaceError(message);
      return;
    }
    if (!retry) idemRef.current = safeRandomUuid();
    setPlacing(true);
    setPlaceError(null);
    logStage("pressed");
    // GA4 step 2 (details accepted, order being sent). Not on automatic retries.
    if (!retry) {
      trackCheckoutStep("add_shipping_info", subtotal - clientDiscount, gaItems(), {
        shipping_tier: normalizeState(form.state) === "Lagos" ? "lagos" : "outside_lagos",
      });
    }

    const phone = form.phone.replace(/[\s-]/g, "");
    const altPhone = form.altPhone.trim();
    try {
      const res = await placeOrderFn({
        data: {
          branch_id: branchId,
          delivery_fee_ngn: 0,
          delivery_state: normalizeState(form.state),
          ...(selectedOption && !outsideLagos ? { delivery_quote_id: selectedOption.id } : {}),
          // "As soon as possible" orders omit the window/schedule so the API
          // treats them as dispatch-now. A scheduled order sends the customer's
          // chosen date + window.
          ...(mode === "asap"
            ? {}
            : {
                delivery_window: chosenWindow,
                scheduled_delivery_at: scheduledIso(scheduleDate, chosenWindow),
              }),
          customer: {
            name: form.name.trim(),
            phone,
            ...(form.email.trim() ? { email: form.email.trim() } : {}),
            ...(altPhone ? { alt_phone: altPhone } : {}),
            address: form.address.trim(),
          },
          items: orderItems,
          ...(form.notes.trim() ? { notes: form.notes.trim() } : {}),
          idempotency_key: idemRef.current,
        },
      });
      logStage("order_created", {
        orderNumber: res.order_number,
        response: { id: res.id, total_ngn: res.total_ngn, is_preorder: res.is_preorder },
      });
      await proceedToPayment(res);
      return;
    } catch (e) {
      // placeOrder runs as a server function; the API's ApiError is serialized
      // across the RPC boundary and reconstructed here so we can branch on
      // code/status (the raw `e` is a plain Error on the client).
      const err = asApiError(e);
      if (err && err.code === "idempotency_in_flight") {
        setTimeout(() => submit(true), 1500); // first attempt still settling — replay same key
        return;
      }
      if (err && err.code === "idempotency_key_reused") {
        await submit(false); // body changed under the same key — fresh attempt
        return;
      }
      let message: string;
      if (err && (err.code === "out_of_stock" || err.code === "out_of_season")) {
        // The API names the juice in plain words. Re-read stock so the cart
        // shows which line to remove or lower.
        message = `${err.message} Remove it or lower the quantity, then place your order again.`;
        fetchProducts().then(refreshProducts).catch(() => {});
      } else if (err && (err.code === "conflict" || err.status === 422)) {
        // Stock/validation conflict — the API message explains (e.g. "only N left").
        message = `${err.message} Adjust your cart and try again.`;
      } else if (err && err.code === "validation_failed" && err.message === "invalid request") {
        // The API's generic schema error. Never show the raw words to a shopper.
        message =
          "We couldn't place your order with these details. Please check your name, phone, address and delivery state, then try again. If it keeps happening, order on WhatsApp and we'll sort it out.";
      } else {
        message = err ? err.message : "Something went wrong placing your order. Please try again.";
      }
      logStage("order_failed", { errorMessage: message, response: err ? { code: err.code, status: err.status } : undefined });
      setPlaceError(message);
      setPlacing(false);
    }
  }

  // ---------- render ----------
  // While redirecting to OPay we call clear(), which empties the basket — stay on
  // the checkout render (not the empty-basket screen) so the overlay covers it.
  // Uses the effective basket (server cart pre-hydration) so a real basket never
  // flashes the empty screen during SSR.
  if (lines.length === 0 && !redirectTo) {
    return (
      <SiteShell>
        <div className="px-5 max-w-3xl mx-auto pt-40 pb-32 text-center">
          <div className="mx-auto mb-5 grid h-20 w-20 place-items-center rounded-full bg-[color:var(--brand-orange)]/10 text-[color:var(--brand-orange)]">
            <ShoppingBag className="h-9 w-9" strokeWidth={1.5} aria-hidden />
          </div>
          <h1 className="font-display text-4xl text-[color:var(--brand)]">Your cart is empty</h1>
          <p className="mt-3 text-[color:var(--brand)]/70">Pick a juice or a bundle to get started.</p>
          <div className="mt-6 flex justify-center gap-3">
            <Link to="/juices" className="rounded-full bg-[color:var(--brand)] text-white px-6 py-3 text-sm font-semibold">Shop Juices</Link>
            <Link to="/shop" className="rounded-full bg-white ring-1 ring-black/10 text-[color:var(--brand)] px-6 py-3 text-sm font-semibold">Bundles</Link>
          </div>
        </div>
      </SiteShell>
    );
  }

  return (
    <SiteShell>
      <RedirectingOverlay url={redirectTo?.url ?? null} trackUrl={redirectTo?.trackUrl} />
      <CheckoutErrorModal message={placeError} onDismiss={() => setPlaceError(null)} />
      <div className="px-5 sm:px-10 max-w-6xl mx-auto pt-32 sm:pt-36 pb-24">
        <Link to="/juices" className="inline-flex items-center gap-2 text-sm font-semibold text-[color:var(--brand)]/70 hover:text-[color:var(--brand-orange)]">
          <ArrowLeft className="h-4 w-4" /> Continue shopping
        </Link>
        <div className="mt-6 flex items-center justify-between gap-3">
          <h1 className="font-display text-4xl sm:text-5xl text-[color:var(--brand)]">Checkout</h1>
          <div className="hidden sm:flex items-center gap-2 text-xs text-[color:var(--brand)]/60"><Lock className="h-3.5 w-3.5" /> Secure order</div>
        </div>

        {droppedCount > 0 && (
          <div className="mt-6 flex items-start gap-3 rounded-2xl bg-[color:var(--brand-orange)]/10 ring-1 ring-[color:var(--brand-orange)]/30 p-4 text-sm text-[color:var(--brand)]" role="status">
            <AlertCircle className="h-5 w-5 shrink-0 text-[color:var(--brand-orange)]" />
            <span>
              {droppedCount === 1 ? "One juice" : `${droppedCount} juices`} in your cart{" "}
              {droppedCount === 1 ? "is" : "are"} no longer available and{" "}
              {droppedCount === 1 ? "has" : "have"} been removed. The total below is what you'll pay.
            </span>
          </div>
        )}

        {postError && (
          <div className="mt-6 flex items-start gap-3 rounded-2xl bg-[color:var(--brand-orange)]/10 ring-1 ring-[color:var(--brand-orange)]/30 p-4 text-sm text-[color:var(--brand)]" role="alert">
            <AlertCircle className="h-5 w-5 shrink-0 text-[color:var(--brand-orange)]" />
            <span>{postError}</span>
          </div>
        )}

        {!branchId && (
          <div className="mt-10 rounded-2xl bg-white ring-1 ring-black/5 p-8 text-center text-[color:var(--brand)]/80">
            Online ordering is temporarily unavailable. Please try again later or order on WhatsApp.
          </div>
        )}

        {branchId && (
          // Native POST is the floor: with JS off, the browser submits straight
          // to the server which creates the order and redirects to payment. When
          // JS is present, onSubmit takes over for the richer flow.
          <form
            method="POST"
            action={CHECKOUT_POST_PATH}
            onSubmit={(e) => { e.preventDefault(); void submit(false); }}
            className="mt-8 grid grid-cols-1 lg:grid-cols-[1.4fr_1fr] gap-8"
          >
            {/* The POST carries its own basket and branch, so it no longer
                depends on the ms_cart cookie surviving the round trip — a
                blocked or expired cookie used to mean "full basket, empty
                submit". Also keeps a branch lookup out of the money path. */}
            <input type="hidden" name={BRANCH_FIELD} value={branchId} />
            {lines.map((l) => (
              <input key={`f-${l.key}`} type="hidden" name={CART_ITEM_FIELD} value={`${l.key}:${l.qty}`} />
            ))}
            {/* LEFT: form */}
            <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} className="rounded-[1.5rem] bg-white ring-1 ring-black/5 p-6 sm:p-8 space-y-8">
              {/* Contact */}
              <section>
                <h2 className="font-display text-2xl text-[color:var(--brand)]">Delivery details</h2>
                <div className="mt-5 grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <Field name="name" label="Full name" value={form.name} onChange={(v) => set("name", v)} placeholder="Adaeze Okeke" autoComplete="name" />
                  <Field name="phone" label="Phone" value={form.phone} onChange={(v) => set("phone", v)} placeholder="0800 000 0000" invalid={form.phone !== "" && !validNgPhone(form.phone)} hint="Enter a valid Nigerian number" autoComplete="tel" inputMode="tel" />
                  <Field name="email" label="Email (optional)" value={form.email} onChange={(v) => set("email", v)} placeholder="you@email.com" className="sm:col-span-2" autoComplete="email" inputMode="email" />
                  <Field name="address" label="Delivery address" value={form.address} onChange={(v) => set("address", v)} placeholder="House no, street, area" className="sm:col-span-2" autoComplete="street-address" />
                  <label className="block sm:col-span-2">
                    <span className="block text-[11px] font-bold uppercase tracking-[0.18em] text-[color:var(--brand)]/55 mb-1.5">Delivery state</span>
                    <select name="state" autoComplete="address-level1" value={normalizeState(form.state)} onChange={(e) => set("state", normalizeState(e.target.value))} className="w-full rounded-xl bg-[color:var(--cream)]/60 px-4 py-3 text-sm text-[color:var(--brand)] ring-1 ring-black/5 focus:ring-2 focus:ring-[color:var(--brand-orange)] focus:outline-none">
                      {NIGERIA_STATES.map((s) => (<option key={s} value={s}>{s}</option>))}
                    </select>
                  </label>
                  <Field name="altPhone" label="Alternate phone (optional)" value={form.altPhone} onChange={(v) => set("altPhone", v)} placeholder="Second number to reach you" className="sm:col-span-2" autoComplete="tel" inputMode="tel" />
                  <Field name="notes" label="Notes (optional)" value={form.notes} onChange={(v) => set("notes", v)} placeholder="Gate code, landmark…" className="sm:col-span-2" />
                </div>
              </section>

              {/* When — as-soon-as-possible or a customer-scheduled date + window */}
              <section>
                <h2 className="font-display text-2xl text-[color:var(--brand)]">Delivery</h2>
                <div className="mt-4 rounded-2xl bg-[color:var(--cream)]/60 p-4 space-y-4">
                  {/* Mode toggle: ASAP (only when same-day is feasible) vs Schedule */}
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      disabled={!immediate}
                      onClick={() => setMode("asap")}
                      className={`rounded-xl px-3 py-2.5 text-left ring-1 transition ${mode === "asap" && immediate ? "bg-[color:var(--brand)] text-white ring-transparent" : "bg-white text-[color:var(--brand)] ring-black/10"} ${!immediate ? "opacity-40 cursor-not-allowed" : ""}`}
                    >
                      <span className="block text-sm font-semibold">As soon as possible</span>
                      <span className={`block text-[11px] ${mode === "asap" && immediate ? "text-white/70" : "text-[color:var(--brand)]/55"}`}>
                        {immediate ? "Delivered today" : "Not available today"}
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setMode("schedule")}
                      className={`rounded-xl px-3 py-2.5 text-left ring-1 transition ${mode === "schedule" ? "bg-[color:var(--brand)] text-white ring-transparent" : "bg-white text-[color:var(--brand)] ring-black/10"}`}
                    >
                      <span className="block text-sm font-semibold">Schedule for later</span>
                      <span className={`block text-[11px] ${mode === "schedule" ? "text-white/70" : "text-[color:var(--brand)]/55"}`}>
                        Pick a date &amp; time
                      </span>
                    </button>
                  </div>

                  {mode === "asap" ? (
                    <div className="flex items-center gap-2 text-sm text-[color:var(--brand)]/70">
                      <Truck className="h-4 w-4 shrink-0" />
                      <span>Delivered today — as soon as possible. No window to pick.</span>
                    </div>
                  ) : (
                    <div className="space-y-3">
                      <label className="block">
                        <span className="block text-[11px] font-bold uppercase tracking-[0.18em] text-[color:var(--brand)]/55 mb-1.5">Delivery date</span>
                        <input
                          type="date"
                          value={scheduleDate}
                          min={minDate}
                          max={maxDate}
                          onChange={(e) => setScheduleDate(e.target.value < minDate ? minDate : (e.target.value || minDate))}
                          className="w-full rounded-xl bg-white px-4 py-3 text-sm text-[color:var(--brand)] ring-1 ring-black/5 focus:ring-2 focus:ring-[color:var(--brand-orange)] focus:outline-none"
                        />
                        <span className="mt-1.5 flex items-center gap-2 text-xs text-[color:var(--brand)]/60">
                          <CalendarClock className="h-3.5 w-3.5 text-[color:var(--brand-orange)] shrink-0" />
                          {formatDeliveryDate(scheduleDate)}
                        </span>
                      </label>

                      {fixedWindow ? (
                        <div className="flex items-center gap-2 text-sm text-[color:var(--brand)]/70">
                          <Truck className="h-4 w-4 shrink-0" />
                          <span>
                            {fixedWindow === "morning" && "Morning · 8am–12pm"}
                            {fixedWindow === "afternoon" && "Afternoon · 12–4pm"}
                            {fixedWindow === "evening" && "Evening · 4–8pm"}
                          </span>
                        </div>
                      ) : (
                        <div>
                          <span className="block text-[11px] font-bold uppercase tracking-[0.18em] text-[color:var(--brand)]/55 mb-2">Pick a window</span>
                          <div className="grid grid-cols-3 gap-2">
                            {(["morning", "afternoon", "evening"] as DeliveryWindow[]).map((w) => {
                              const isSelectable = selectableWindows.includes(w);
                              const active = selectedWindow === w;
                              const label = w === "morning" ? "Morning" : w === "afternoon" ? "Afternoon" : "Evening";
                              return (
                                <button
                                  key={w}
                                  type="button"
                                  disabled={!isSelectable}
                                  onClick={() => setSelectedWindow(w)}
                                  className={`rounded-xl px-2 py-2 text-xs font-semibold ring-1 transition ${active && isSelectable ? "bg-[color:var(--brand)] text-white ring-transparent" : "bg-white text-[color:var(--brand)] ring-black/10"} ${!isSelectable ? "opacity-30 cursor-not-allowed" : ""}`}
                                >
                                  {label}
                                </button>
                              );
                            })}
                          </div>
                          <p className="mt-2 text-xs text-[color:var(--brand)]/55">
                            {selectedWindow === "morning" && "8am–12pm"}
                            {selectedWindow === "afternoon" && "12–4pm"}
                            {selectedWindow === "evening" && "4–8pm"}
                          </p>
                        </div>
                      )}
                    </div>
                  )}
                  <div
                    role="note"
                    className="flex items-start gap-3 rounded-2xl bg-[color:var(--brand-orange)]/10 ring-2 ring-[color:var(--brand-orange)]/60 p-4"
                  >
                    <Truck
                      className="h-5 w-5 shrink-0 text-[color:var(--brand-orange)]"
                      aria-hidden
                    />
                    <div>
                      <p className="text-sm font-bold text-[color:var(--brand)]">
                        Delivery fee is not included in your total.
                      </p>
                      <p className="mt-0.5 text-sm font-semibold text-[color:var(--brand)]/80">
                        We'll contact you with your delivery fee after you place your order.
                      </p>
                    </div>
                  </div>
                </div>
              </section>

              {/* Delivery cost (kept for live-quotes path; hidden when LIVE_COURIER_QUOTES is off) */}
              {LIVE_COURIER_QUOTES && !outsideLagos && (
                <section>
                  <h2 className="font-display text-2xl text-[color:var(--brand)]">Delivery fee</h2>
                  {quoting ? (
                    <div className="mt-3 flex items-center gap-2 text-sm text-[color:var(--brand)]/60"><Loader2 className="h-4 w-4 animate-spin" /> Finding couriers…</div>
                  ) : options.length > 0 ? (
                    <div className="mt-3 grid gap-2">
                      {options.map((o) => {
                        const active = o.id === selectedId;
                        return (
                          <button key={o.id} type="button" onClick={() => setSelectedId(o.id)} className={`flex items-center justify-between rounded-2xl px-4 py-3 text-left ring-2 transition ${active ? "ring-[color:var(--brand-orange)] bg-[color:var(--brand-orange)]/5" : "ring-black/5 hover:ring-black/15"}`}>
                            <div>
                              <div className="font-semibold text-[color:var(--brand)]">{o.courier_name}</div>
                              <div className="text-xs text-[color:var(--brand)]/60">{o.eta_minutes != null ? `~${o.eta_minutes} min` : "ETA on dispatch"}{o.on_demand ? " · on-demand" : ""}</div>
                            </div>
                            <div className="flex items-center gap-2">
                              <span className="font-semibold text-[color:var(--brand)]">{formatNaira(o.fee_ngn)}</span>
                              {active && <Check className="h-4 w-4 text-[color:var(--brand-orange)]" />}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  ) : (
                    <p className="mt-3 rounded-2xl bg-[color:var(--cream)]/60 p-4 text-sm text-[color:var(--brand)]/75">
                      {form.address.trim().length >= 5 ? (quoteNotice ?? "We'll contact you with your delivery fee after you order.") : "Enter your address to continue."}
                    </p>
                  )}
                </section>
              )}
            </motion.div>

            {/* RIGHT: summary */}
            <aside className="rounded-[1.5rem] bg-[color:var(--brand)] text-white p-6 sm:p-7 h-fit lg:sticky lg:top-28">
              <div className="flex items-center gap-2 text-[11px] font-bold uppercase tracking-[0.22em] text-white/60"><ShoppingBag className="h-3.5 w-3.5" /> Order summary</div>
              <div className="mt-5 space-y-3">
                {lines.map((it) => (
                  <div key={it.key} className="flex items-start gap-3 text-sm">
                    <div className="grid h-12 w-12 place-items-center rounded-lg shrink-0 bg-white/10">{it.image ? <img src={webpSrc(it.image)} alt="" className="h-10 w-10 object-contain" /> : <span aria-hidden>🧃</span>}</div>
                    <div className="flex-1 min-w-0">
                      <div className="font-semibold truncate">{it.name}</div>
                      <div className="text-xs text-white/60">{it.size} · ×{it.qty}</div>
                      <div
                        className={`mt-0.5 text-[11px] ${it.problem ? "text-[color:var(--brand-orange)] font-medium" : "text-white/50"}`}
                        role={it.problem ? "alert" : undefined}
                      >
                        {it.problem ?? `${it.stock} in stock`}
                      </div>
                    </div>
                    <div className="font-semibold shrink-0">{formatNaira(it.unitPrice * it.qty)}</div>
                  </div>
                ))}
              </div>
              <div className="mt-5 pt-5 border-t border-white/10 space-y-2 text-sm">
                <Row label="Subtotal" value={formatNaira(subtotalDisplay)} />
                {discountDisplay.applied && (
                  <Row label={discountDisplay.applied.rule.name} value={`−${formatNaira(discountDisplay.discountNgn)}`} />
                )}
                <Row label="Delivery" value={deliveryFee > 0 ? formatNaira(deliveryFee) : DELIVERY_FEE_PENDING} />
                <div className="mt-3 pt-3 border-t border-white/10 flex items-center justify-between">
                  <span className="text-xs uppercase tracking-[0.2em] text-white/60">
                    {deliveryFee > 0 ? "Total" : TOTAL_JUICE_ONLY}
                  </span>
                  <span className="font-display text-2xl font-semibold">{formatNaira(totalDisplay)}</span>
                </div>
              </div>

              <button
                type="submit"
                disabled={!canPlace}
                aria-busy={placing}
                className="mt-5 w-full rounded-full bg-[color:var(--brand-orange)] text-white px-6 py-4 text-sm font-bold disabled:opacity-40 hover:opacity-90 transition flex items-center justify-center gap-2"
              >
                {placing ? (
                  <><Loader2 className="h-4 w-4 animate-spin" /> Opening payment…</>
                ) : (
                  <>Place order — {formatNaira(totalDisplay)}</>
                )}
              </button>
              {blockedByStock ? (
                <p className="mt-2 text-center text-[11px] font-semibold text-[color:var(--brand-orange)]" role="status">
                  Some juice in your order is no longer available. Remove it or lower the quantity to continue.
                </p>
              ) : (
                <p className="mt-2 text-center text-[11px] text-white/50">You'll pay securely online.</p>
              )}
            </aside>
          </form>
        )}
      </div>
    </SiteShell>
  );
}

/** A blocking error popup for checkout problems — empty required fields or a
 *  payment window that failed to open. Replaces the old easy-to-miss inline note. */
function CheckoutErrorModal({ message, onDismiss }: { message: string | null; onDismiss: () => void }) {
  return (
    <AnimatePresence>
      {message && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          className="fixed inset-0 z-[70] flex items-center justify-center p-4"
          role="alertdialog"
          aria-modal="true"
        >
          <div className="absolute inset-0 bg-black/40 backdrop-blur-sm" onClick={onDismiss} />
          <motion.div
            initial={{ scale: 0.94, opacity: 0, y: 8 }}
            animate={{ scale: 1, opacity: 1, y: 0 }}
            exit={{ scale: 0.94, opacity: 0, y: 8 }}
            transition={{ type: "spring", damping: 24, stiffness: 280 }}
            className="relative w-full max-w-sm rounded-2xl bg-white p-6 shadow-2xl text-center"
          >
            <div className="mx-auto grid h-12 w-12 place-items-center rounded-full bg-[color:var(--brand-orange)]/10">
              <AlertCircle className="h-6 w-6 text-[color:var(--brand-orange)]" />
            </div>
            <h3 className="mt-3 font-display text-xl text-[color:var(--brand)]">One more thing</h3>
            <p className="mt-1.5 text-sm text-[color:var(--brand)]/75">{message}</p>
            <button
              onClick={onDismiss}
              className="mt-5 w-full rounded-full bg-[color:var(--brand)] text-white px-6 py-3 text-sm font-bold hover:opacity-90 transition"
            >
              Got it
            </button>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (<div className="flex items-start justify-between gap-4 text-white/80"><span>{label}</span><span className="font-semibold text-white text-right">{value}</span></div>);
}

function Field({ name, label, value, onChange, placeholder, className, invalid, hint, autoComplete, inputMode }: { name?: string; label: string; value: string; onChange: (v: string) => void; placeholder?: string; className?: string; invalid?: boolean; hint?: string; autoComplete?: string; inputMode?: "text" | "tel" | "email" }) {
  return (
    <label className={`block ${className ?? ""}`}>
      <span className="block text-[11px] font-bold uppercase tracking-[0.18em] text-[color:var(--brand)]/55 mb-1.5">{label}</span>
      <input name={name} value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} autoComplete={autoComplete} inputMode={inputMode} className={`w-full rounded-xl bg-[color:var(--cream)]/60 px-4 py-3 text-sm text-[color:var(--brand)] placeholder-[color:var(--brand)]/40 ring-1 focus:ring-2 focus:outline-none transition ${invalid ? "ring-[color:var(--brand-orange)]/60 focus:ring-[color:var(--brand-orange)]" : "ring-black/5 focus:ring-[color:var(--brand-orange)]"}`} />
      {invalid && hint && <span className="mt-1 block text-xs text-[color:var(--brand-orange)]">{hint}</span>}
    </label>
  );
}
