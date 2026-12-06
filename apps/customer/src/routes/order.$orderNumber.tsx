import { useCallback, useEffect, useRef, useState } from "react";
import { trackPurchaseOnce } from "@/lib/analytics";
import { createFileRoute, Link, useParams } from "@tanstack/react-router";
import { Loader2, AlertCircle } from "lucide-react";
import { SiteShell } from "@/components/SiteShell";
import { trackOrder } from "@/lib/api/server-fns";
import { ApiError } from "@/lib/api/client";
import type { ApiOrderTracking } from "@/lib/api/types";
import { deriveJourney } from "@/lib/order-journey";
import { OrderTimeline } from "@/components/OrderTimeline";
import { RiderCard } from "@/components/RiderCard";
import { OrderSummaryCard } from "@/components/OrderSummaryCard";
import { PaymentHoldBanner } from "@/components/PaymentHoldBanner";
import { PreorderRequestPanel } from "@/components/PreorderRequestPanel";
import { requestHeading, requestPageState } from "@/lib/preorder-request";

export const Route = createFileRoute("/order/$orderNumber")({
  // Private order status: keep it out of search results.
  head: () => ({
    meta: [
      { title: "Your order — Mrs. Samuel Fruit Juice" },
      { name: "robots", content: "noindex, nofollow" },
    ],
  }),
  component: OrderPage,
});

function storedPhone(orderNumber: string): string | null {
  try {
    const raw = localStorage.getItem(`ms_track_${orderNumber}`);
    return raw ? (JSON.parse(raw).phone ?? null) : null;
  } catch {
    return null;
  }
}

const TERMINAL = new Set(["delivered", "cancelled"]);

function fmtDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString("en-NG", {
    timeZone: "Africa/Lagos",
    weekday: "short",
    day: "numeric",
    month: "short",
  });
}

function OrderPage() {
  const { orderNumber } = useParams({ from: "/order/$orderNumber" });
  const [phone, setPhone] = useState<string | null>(null);
  const [phoneInput, setPhoneInput] = useState("");
  const [order, setOrder] = useState<ApiOrderTracking | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    setPhone(storedPhone(orderNumber));
  }, [orderNumber]);

  const load = useCallback(
    async (p: string) => {
      setLoading(true);
      try {
        const o = await trackOrder({ data: { orderNumber, phone: p } });
        setOrder(o);
        setError(null);
        if (!TERMINAL.has(o.status) && document.visibilityState === "visible") {
          timerRef.current = setTimeout(() => void load(p), 20000);
        }
      } catch (e) {
        setError(
          e instanceof ApiError
            ? e.message
            : "We couldn't find an order with that number and phone.",
        );
      } finally {
        setLoading(false);
      }
    },
    [orderNumber],
  );

  useEffect(() => {
    if (!phone) return;
    void load(phone);
    const onVis = () => {
      if (document.visibilityState === "visible" && order && !TERMINAL.has(order.status))
        void load(phone);
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      clearTimeout(timerRef.current);
      document.removeEventListener("visibilitychange", onVis);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phone, load]);

  // GA4 purchase (SEO F5): once per order per browser, when payment is confirmed.
  useEffect(() => {
    if (order?.payment_status === "paid") {
      trackPurchaseOnce(
        orderNumber,
        order.total_ngn,
        (order.items ?? []).map((i) => ({
          item_id: i.name,
          item_name: i.name,
          ...(i.size_ml ? { item_variant: `${i.size_ml}ml` } : {}),
          price: i.unit_price_ngn,
          quantity: i.quantity,
        })),
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [order?.payment_status, order?.total_ngn, orderNumber]);

  const journey = order ? deriveJourney(order) : null;
  // A pre-order request (track D) has its own page states until it is paid.
  const request = order ? requestPageState(order) : null;

  return (
    <SiteShell>
      <div className="px-5 sm:px-10 max-w-2xl mx-auto pt-32 sm:pt-36 pb-24">
        {/* Before the order loads there is no status yet, so give the page its
            own heading. Once loaded, the status below is the page heading. */}
        {!order && (
          <h1 className="font-display text-4xl text-[color:var(--brand)]">Your order</h1>
        )}
        <p className={`text-sm text-[color:var(--brand)]/70 ${order ? "" : "mt-2"}`}>
          Order number{" "}
          <span className="font-semibold text-[color:var(--brand)] break-all">{orderNumber}</span>
        </p>

        {!phone && (
          <div className="mt-8 rounded-2xl bg-white ring-1 ring-black/5 p-6">
            <p className="text-sm text-[color:var(--brand)]/75">
              Enter the phone number on the order to view its status.
            </p>
            <div className="mt-3 flex gap-2">
              <input
                value={phoneInput}
                onChange={(e) => setPhoneInput(e.target.value)}
                placeholder="0800 000 0000"
                aria-label="Phone number on the order"
                type="tel"
                inputMode="tel"
                autoComplete="tel"
                className="min-w-0 flex-1 rounded-xl bg-[color:var(--cream)]/60 px-4 py-3 text-base sm:text-sm ring-1 ring-black/5 focus:ring-2 focus:ring-[color:var(--brand-orange)] focus:outline-none"
              />
              <button
                onClick={() => setPhone(phoneInput.replace(/[\s-]/g, ""))}
                className="rounded-xl bg-[color:var(--brand)] text-white px-5 text-sm font-semibold"
              >
                View
              </button>
            </div>
          </div>
        )}

        {phone && loading && !order && (
          <div className="mt-10 flex items-center gap-2 text-[color:var(--brand)]/60">
            <Loader2 className="h-5 w-5 animate-spin" /> Loading…
          </div>
        )}
        {phone && error && !order && (
          <div className="mt-8 rounded-2xl bg-white ring-1 ring-black/5 p-6 text-[color:var(--brand)]/80">
            <AlertCircle className="inline h-4 w-4 mr-1" /> {error}
          </div>
        )}

        {order && journey && (
          <div className="mt-3 space-y-5">
            <div aria-live="polite">
              <h1 className="font-display text-4xl text-[color:var(--brand)]">
                {request
                  ? requestHeading(request)
                  : journey.special === "cancelled"
                    ? "Order cancelled"
                    : journey.special === "reconcile"
                      ? "Confirming your payment"
                      : journey.special === "payment_hold"
                        ? "Almost there"
                        : journey.currentStep.label === "Delivered"
                          ? "Delivered 🎉"
                          : journey.currentStep.label}
              </h1>
              {request ? (
                <p className="mt-1 text-sm text-[color:var(--brand)]/70">Pre-order request</p>
              ) : (
                <p className="mt-1 text-sm text-[color:var(--brand)]/70">{journey.methodLabel}</p>
              )}
              <dl className="mt-3 flex flex-wrap gap-x-6 gap-y-1 text-xs text-[color:var(--brand)]/70">
                <div>
                  {request ? "Requested" : "Ordered"}{" "}
                  <span className="font-semibold">{fmtDate(order.created_at)}</span>
                </div>
                {order.delivery_state && (
                  <div>
                    Delivery to <span className="font-semibold">{order.delivery_state}</span>
                  </div>
                )}
                {order.scheduled_delivery_at && (
                  <div>
                    Arriving{" "}
                    <span className="font-semibold">{fmtDate(order.scheduled_delivery_at)}</span>
                  </div>
                )}
              </dl>
            </div>

            {request && <PreorderRequestPanel order={order} state={request} phone={phone} />}

            {!request && journey.special === "payment_hold" && (
              <PaymentHoldBanner
                order={order}
                phone={phone}
              />
            )}
            {journey.special === "reconcile" && (
              <div className="rounded-2xl bg-[color:var(--cream)]/70 p-5 ring-1 ring-black/5 text-sm text-[color:var(--brand)]/80">
                We've received your payment and we're just confirming the details. We'll message you
                shortly — no action needed.
              </div>
            )}

            {!request && journey.special === "none" && (
              <div className="rounded-2xl bg-white ring-1 ring-black/5 p-6">
                <OrderTimeline steps={journey.steps} />
              </div>
            )}

            {!request &&
              journey.track === "live" &&
              order.delivery &&
              journey.special === "none" && <RiderCard delivery={order.delivery} />}

            <OrderSummaryCard
              items={order.items}
              subtotalNgn={order.subtotal_ngn}
              discountNgn={order.discount_ngn ?? 0}
              discountLabel={order.discount_label ?? null}
              deliveryFeeNgn={order.delivery_fee_ngn}
              totalNgn={order.total_ngn}
              scheduledDeliveryAt={order.scheduled_delivery_at}
            />

            {order.support_whatsapp && (
              <a
                href={order.support_whatsapp.url}
                target="_blank"
                rel="noreferrer"
                className="block w-full rounded-full bg-[#25D366] text-white px-6 py-3 text-center text-sm font-bold"
              >
                💬 Need help? WhatsApp us
              </a>
            )}
            <div className="flex flex-wrap gap-3">
              <Link
                to="/juices"
                className="rounded-full bg-[color:var(--brand)] text-white px-6 py-3 text-sm font-semibold"
              >
                Order more
              </Link>
              <Link
                to="/"
                className="rounded-full bg-white ring-1 ring-black/10 text-[color:var(--brand)] px-6 py-3 text-sm font-semibold"
              >
                Back home
              </Link>
            </div>
          </div>
        )}
      </div>
    </SiteShell>
  );
}
