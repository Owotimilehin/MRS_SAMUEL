import { Link } from "@tanstack/react-router";
import { CalendarClock, MessageCircle } from "lucide-react";
import type { ApiOrderTracking } from "@/lib/api/types";
import { formatWantedDate, type RequestPageState } from "@/lib/preorder-request";
import { PaymentHoldBanner } from "@/components/PaymentHoldBanner";

function fmtDateTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString("en-NG", {
    timeZone: "Africa/Lagos",
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  });
}

const card =
  "rounded-2xl bg-white ring-1 ring-black/5 p-6 text-sm text-[color:var(--brand)]/80 space-y-2";

/** The order page for a pre-order request until it is paid (December 2026 spec, track D). */
export function PreorderRequestPanel({
  order,
  state,
  phone,
}: {
  order: ApiOrderTracking;
  state: RequestPageState;
  phone: string | null;
}) {
  if (state === "waiting") {
    return (
      <div className={card}>
        <p>
          Thank you. We have your request and will reply on WhatsApp or by phone to say whether we
          can make it and to confirm the delivery date.
        </p>
        {order.preorder_wanted_date && (
          <p className="flex items-center gap-2">
            <CalendarClock className="h-4 w-4" /> You asked for{" "}
            <span className="font-semibold text-[color:var(--brand)]">
              {formatWantedDate(order.preorder_wanted_date)}
            </span>
          </p>
        )}
        <p className="font-semibold text-[color:var(--brand)]">
          Nothing is charged until we accept.
        </p>
      </div>
    );
  }

  if (state === "accepted_pay") {
    return (
      <>
        <div className={card}>
          <p className="font-semibold text-[color:var(--brand)]">
            Good news: we can make this for you.
          </p>
          {order.scheduled_delivery_at && (
            <p className="flex items-center gap-2">
              <CalendarClock className="h-4 w-4" /> Delivery on{" "}
              <span className="font-semibold text-[color:var(--brand)]">
                {new Date(order.scheduled_delivery_at).toLocaleDateString("en-NG", {
                  timeZone: "Africa/Lagos",
                  weekday: "short",
                  day: "numeric",
                  month: "short",
                })}
              </span>
            </p>
          )}
          {order.preorder_accept_note && (
            <p className="flex items-start gap-2">
              <MessageCircle className="h-4 w-4 mt-0.5 shrink-0" /> {order.preorder_accept_note}
            </p>
          )}
          {order.preorder_pay_by && (
            <p>
              Please pay by{" "}
              <span className="font-semibold text-[color:var(--brand)]">
                {fmtDateTime(order.preorder_pay_by)}
              </span>{" "}
              to confirm it. After that the pre-order closes.
            </p>
          )}
        </div>
        <PaymentHoldBanner order={order} phone={phone} />
      </>
    );
  }

  if (state === "closed_unpaid") {
    return (
      <div className={card}>
        <p>
          We accepted this pre-order, but it was not paid in time, so it has closed. Nothing was
          charged.
        </p>
        <Link
          to="/pre-order"
          className="inline-block font-semibold underline underline-offset-4 text-[color:var(--brand)]"
        >
          Send a new request
        </Link>
      </div>
    );
  }

  // declined
  return (
    <div className={card}>
      <p>Sorry, we can't make this one.</p>
      {order.preorder_decline_reason && (
        <p className="font-semibold text-[color:var(--brand)]">{order.preorder_decline_reason}</p>
      )}
      <p>Nothing was charged.</p>
      <Link
        to="/juices"
        className="inline-block font-semibold underline underline-offset-4 text-[color:var(--brand)]"
      >
        See what we have today
      </Link>
    </div>
  );
}
