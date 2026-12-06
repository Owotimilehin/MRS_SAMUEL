import { useMemo, useState } from "react";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { AlertCircle, Loader2, Plus, Trash2 } from "lucide-react";
import { SiteShell } from "@/components/SiteShell";
import { fetchProducts, sendPreorderRequest } from "@/lib/api/server-fns";
import { asApiError } from "@/lib/api/client";
import { formatNaira } from "@/lib/cart";
import { validNgPhone } from "@/lib/checkout-post";
import { NIGERIA_STATES, normalizeState } from "@/lib/nigeria-states";
import { safeRandomUuid } from "@/lib/uuid";
import { seo } from "@/lib/seo";
import {
  preselectFor,
  requestOptions,
  requestSubtotal,
  wantedDateBounds,
  type RequestOption,
} from "@/lib/preorder-request";

// A form, like checkout: kept out of search results (seo/AGENT.md covers
// content pages; utility pages such as /checkout are noindex).
export const Route = createFileRoute("/pre-order")({
  head: () =>
    seo({
      title: "Request a Pre-order | Mrs. Samuel",
      description:
        "Ask for any Mrs. Samuel juice, even one that is sold out or out of season. We reply to confirm the date. Nothing is charged until we accept.",
      path: "/pre-order",
      noIndex: true,
    }),
  validateSearch: (s: Record<string, unknown>): { juice?: string } => ({
    juice: typeof s.juice === "string" && s.juice ? s.juice : undefined,
  }),
  loader: async () => ({ products: await fetchProducts() }),
  component: Page,
});

interface Line {
  key: string;
  variantId: string;
  quantity: number;
}

const inputCls =
  "w-full rounded-xl bg-[color:var(--cream)]/60 px-4 py-3 text-base sm:text-sm text-[color:var(--brand)] ring-1 ring-black/5 focus:ring-2 focus:ring-[color:var(--brand-orange)] focus:outline-none";
const labelCls =
  "block text-[11px] font-bold uppercase tracking-[0.18em] text-[color:var(--brand)]/55 mb-1.5";

function optionText(o: RequestOption): string {
  return `${o.name} ${o.size} · ${formatNaira(o.priceNgn)}${o.label ? ` · ${o.label}` : ""}`;
}

function Page() {
  const { products } = Route.useLoaderData();
  const { juice } = Route.useSearch();
  const navigate = useNavigate();
  const options = useMemo(() => requestOptions(products), [products]);
  const byId = useMemo(() => new Map(options.map((o) => [o.variantId, o])), [options]);
  const bounds = useMemo(() => wantedDateBounds(Date.now()), []);
  const first = preselectFor(options, juice) ?? options[0] ?? null;

  const [lines, setLines] = useState<Line[]>(() =>
    first ? [{ key: safeRandomUuid(), variantId: first.variantId, quantity: 1 }] : [],
  );
  const [form, setForm] = useState({
    name: "",
    phone: "",
    email: "",
    address: "",
    state: "Lagos",
    date: bounds.min,
    notes: "",
  });
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // One key per attempt, kept across retries of the same send so a retry never makes a second request.
  const [idemKey, setIdemKey] = useState(() => safeRandomUuid());
  const set = <K extends keyof typeof form>(k: K, v: string) => {
    setForm((p) => ({ ...p, [k]: v }));
    setIdemKey(safeRandomUuid());
  };
  const setLine = (key: string, patch: Partial<Line>) => {
    setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));
    setIdemKey(safeRandomUuid());
  };

  const priced = lines
    .map((l) => ({ ...l, option: byId.get(l.variantId) }))
    .filter((l): l is Line & { option: RequestOption } => !!l.option);
  const subtotal = requestSubtotal(
    priced.map((l) => ({ priceNgn: l.option.priceNgn, quantity: l.quantity })),
  );

  const problems: string[] = [];
  if (priced.length === 0) problems.push("choose at least one juice");
  if (!form.name.trim()) problems.push("your name");
  if (!validNgPhone(form.phone)) problems.push("a valid phone number");
  if (form.address.trim().length < 3) problems.push("your delivery address");
  if (!form.date || form.date < bounds.min || form.date > bounds.max)
    problems.push("a date from tomorrow onwards");

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (problems.length > 0) {
      setError(`Please add ${problems.join(", ")}.`);
      return;
    }
    setSending(true);
    setError(null);
    const phone = form.phone.replace(/[\s-]/g, "");
    try {
      const placed = await sendPreorderRequest({
        data: {
          idempotency_key: idemKey,
          items: priced.map((l) => ({ variant_id: l.variantId, quantity: l.quantity })),
          customer: {
            name: form.name.trim(),
            phone,
            address: form.address.trim(),
            ...(form.email.trim() ? { email: form.email.trim() } : {}),
          },
          delivery_state: normalizeState(form.state),
          wanted_date: form.date,
          ...(form.notes.trim() ? { notes: form.notes.trim() } : {}),
        },
      });
      // Same as checkout: the order page and the ongoing-order pill read the phone from here.
      try {
        localStorage.setItem(
          `ms_track_${placed.order_number}`,
          JSON.stringify({ phone, placedAt: new Date().toISOString() }),
        );
      } catch {
        /* ignore storage failures */
      }
      await navigate({ to: "/order/$orderNumber", params: { orderNumber: placed.order_number } });
    } catch (err) {
      const api = asApiError(err);
      setError(
        api?.message ??
          "We couldn't send your request. Please try again, or message us on WhatsApp.",
      );
      setSending(false);
    }
  }

  return (
    <SiteShell>
      <div className="px-5 sm:px-10 max-w-3xl mx-auto pt-32 sm:pt-36 pb-24">
        <h1 className="font-display text-4xl sm:text-5xl text-[color:var(--brand)]">
          Request a pre-order
        </h1>
        <p className="mt-3 text-[color:var(--brand)]/75">
          Ask for any of our juices, even one that is sold out or out of season. We will reply to
          say whether we can make it and confirm the delivery date. Nothing is charged until we
          accept. We then tell you when to pay by: up to 48 hours, sooner if delivery is close.
        </p>

        {options.length === 0 ? (
          <div className="mt-8 rounded-2xl bg-white ring-1 ring-black/5 p-6 text-[color:var(--brand)]/80">
            We can't take requests right now. Please message us on WhatsApp.
          </div>
        ) : (
          <form
            onSubmit={(e) => void submit(e)}
            className="mt-8 space-y-8 rounded-[1.5rem] bg-white ring-1 ring-black/5 p-6 sm:p-8"
            noValidate
          >
            <section>
              <h2 className="font-display text-2xl text-[color:var(--brand)]">Your juices</h2>
              <div className="mt-4 space-y-3">
                {lines.map((l, i) => (
                  <div key={l.key} className="flex flex-wrap items-end gap-3">
                    <label className="block min-w-0 flex-1 basis-60">
                      <span className={labelCls}>
                        Juice and size {lines.length > 1 ? i + 1 : ""}
                      </span>
                      <select
                        className={inputCls}
                        value={l.variantId}
                        onChange={(e) => setLine(l.key, { variantId: e.target.value })}
                      >
                        {options.map((o) => (
                          <option key={o.variantId} value={o.variantId}>
                            {optionText(o)}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="block w-24">
                      <span className={labelCls}>Bottles</span>
                      <input
                        className={inputCls}
                        type="number"
                        inputMode="numeric"
                        min={1}
                        max={200}
                        value={l.quantity}
                        onChange={(e) =>
                          setLine(l.key, {
                            quantity: Math.max(1, Math.min(200, Number(e.target.value) || 1)),
                          })
                        }
                      />
                    </label>
                    {lines.length > 1 && (
                      <button
                        type="button"
                        onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))}
                        className="mb-1 rounded-full p-2 text-[color:var(--brand)]/60 hover:text-[color:var(--brand)]"
                        aria-label="Remove this juice"
                      >
                        <Trash2 className="h-5 w-5" />
                      </button>
                    )}
                  </div>
                ))}
              </div>
              <button
                type="button"
                onClick={() =>
                  setLines((ls) => [
                    ...ls,
                    { key: safeRandomUuid(), variantId: options[0]!.variantId, quantity: 1 },
                  ])
                }
                className="mt-3 inline-flex items-center gap-1.5 text-sm font-semibold text-[color:var(--brand)] underline underline-offset-4"
              >
                <Plus className="h-4 w-4" /> Add another juice
              </button>
              <p className="mt-4 text-sm text-[color:var(--brand)]/75">
                At today's prices:{" "}
                <span className="font-semibold text-[color:var(--brand)]">
                  {formatNaira(subtotal)}
                </span>
                . Any discount is applied when we accept, and the total we confirm is what you pay.
              </p>
            </section>

            <section>
              <h2 className="font-display text-2xl text-[color:var(--brand)]">Your details</h2>
              <div className="mt-4 grid grid-cols-1 sm:grid-cols-2 gap-4">
                <label className="block">
                  <span className={labelCls}>Full name</span>
                  <input
                    className={inputCls}
                    value={form.name}
                    onChange={(e) => set("name", e.target.value)}
                    autoComplete="name"
                    placeholder="Adaeze Okeke"
                  />
                </label>
                <label className="block">
                  <span className={labelCls}>Phone</span>
                  <input
                    className={inputCls}
                    value={form.phone}
                    onChange={(e) => set("phone", e.target.value)}
                    autoComplete="tel"
                    inputMode="tel"
                    type="tel"
                    placeholder="0800 000 0000"
                  />
                </label>
                <label className="block sm:col-span-2">
                  <span className={labelCls}>Email (optional)</span>
                  <input
                    className={inputCls}
                    value={form.email}
                    onChange={(e) => set("email", e.target.value)}
                    autoComplete="email"
                    inputMode="email"
                    type="email"
                    placeholder="you@email.com"
                  />
                </label>
                <label className="block sm:col-span-2">
                  <span className={labelCls}>Delivery address</span>
                  <input
                    className={inputCls}
                    value={form.address}
                    onChange={(e) => set("address", e.target.value)}
                    autoComplete="street-address"
                    placeholder="House no, street, area"
                  />
                </label>
                <label className="block">
                  <span className={labelCls}>Delivery state</span>
                  <select
                    className={inputCls}
                    value={normalizeState(form.state)}
                    onChange={(e) => set("state", normalizeState(e.target.value))}
                    autoComplete="address-level1"
                  >
                    {NIGERIA_STATES.map((s) => (
                      <option key={s} value={s}>
                        {s}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="block">
                  <span className={labelCls}>When would you like it?</span>
                  <input
                    className={inputCls}
                    type="date"
                    min={bounds.min}
                    max={bounds.max}
                    value={form.date}
                    onChange={(e) => set("date", e.target.value)}
                  />
                </label>
                <label className="block sm:col-span-2">
                  <span className={labelCls}>Note (optional)</span>
                  <textarea
                    className={inputCls}
                    rows={3}
                    maxLength={1000}
                    value={form.notes}
                    onChange={(e) => set("notes", e.target.value)}
                    placeholder="An event, a time of day, anything we should know"
                  />
                </label>
              </div>
            </section>

            {error && (
              <div
                role="alert"
                className="flex items-start gap-3 rounded-2xl bg-[color:var(--brand-orange)]/10 ring-1 ring-[color:var(--brand-orange)]/30 p-4 text-sm text-[color:var(--brand)]"
              >
                <AlertCircle className="h-5 w-5 shrink-0 text-[color:var(--brand-orange)]" />
                <span>{error}</span>
              </div>
            )}

            <button
              type="submit"
              disabled={sending}
              className="w-full rounded-full bg-[color:var(--brand)] text-white px-6 py-4 text-sm font-bold disabled:opacity-60 flex items-center justify-center gap-2"
            >
              {sending ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" /> Sending…
                </>
              ) : (
                "Send request"
              )}
            </button>
            <p className="text-center text-xs text-[color:var(--brand)]/60">
              Want something in stock today?{" "}
              <Link to="/juices" className="underline underline-offset-4">
                Order as normal
              </Link>
              .
            </p>
          </form>
        )}
      </div>
    </SiteShell>
  );
}
