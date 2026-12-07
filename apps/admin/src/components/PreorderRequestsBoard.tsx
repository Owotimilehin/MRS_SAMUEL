/**
 * Pre-order requests (website updates, December 2026, track D): the list with
 * Accept and Decline, shared by the owner screen and the branch Orders tab.
 * The API keeps branch staff to their own branch.
 */
import { useCallback, useEffect, useState } from "react";
import { api, humanizeError } from "../lib/api.js";
import { useAuthUser } from "../lib/auth.js";
import { formatDate, formatDateTime, ngn } from "../lib/format.js";
import { toast } from "../lib/toast.js";
import {
  FILTERS,
  canDecide,
  defaultDeliveryDate,
  itemsSummary,
  lagosToday,
  requestStatusLabel,
  type DecisionResult,
  type PreorderRequestRow,
  type RequestFilter,
} from "../lib/preorder-requests.js";
import { WINDOW_LABELS, formatLagosDay, windowsForDate, type DeliveryWindow } from "@ms/shared";
import { InlineLoader } from "./Spinner.js";
import { Modal } from "./Modal.js";

export function PreorderRequestsBoard({ onCount }: { onCount?: (waiting: number) => void }): JSX.Element {
  const user = useAuthUser();
  const mayDecide = canDecide(user.capabilities);
  const [filter, setFilter] = useState<RequestFilter>("requested");
  const [rows, setRows] = useState<PreorderRequestRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [accepting, setAccepting] = useState<PreorderRequestRow | null>(null);
  const [declining, setDeclining] = useState<PreorderRequestRow | null>(null);
  const [result, setResult] = useState<DecisionResult | null>(null);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      const res = await api<{ data: PreorderRequestRow[] }>(`/preorder-requests?status=${filter}`);
      setRows(res.data);
      if (filter === "requested") onCount?.(res.data.length);
    } catch (err) {
      toast.error(humanizeError(err));
    } finally {
      setLoading(false);
    }
  }, [filter, onCount]);

  useEffect(() => {
    void load();
  }, [load]);

  async function showMessage(r: PreorderRequestRow): Promise<void> {
    try {
      const res = await api<{ data: { order_number: string; text: string; wa_link: string | null; order_url: string } }>(
        `/preorder-requests/${r.id}/message`,
      );
      setResult({
        order_number: r.order_number,
        preorder_request_status: r.preorder_request_status,
        pay_by: r.pay_by,
        notify_method: r.notify_method,
        message: { text: res.data.text, wa_link: res.data.wa_link, order_url: res.data.order_url },
        whatsapp: null,
      });
    } catch (err) {
      toast.error(humanizeError(err));
    }
  }

  return (
    <>
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 14 }} role="tablist" aria-label="Which requests">
        {FILTERS.map((f) => (
          <button
            key={f.value}
            type="button"
            role="tab"
            aria-selected={filter === f.value}
            className={`btn btn--sm ${filter === f.value ? "btn--primary" : "btn--subtle"}`}
            onClick={() => setFilter(f.value)}
          >
            {f.label}
          </button>
        ))}
      </div>

      {loading ? (
        <InlineLoader />
      ) : rows.length === 0 ? (
        <div className="empty">
          <div className="empty__title">
            {filter === "requested" ? "No requests waiting for a reply" : "Nothing here"}
          </div>
          Customers ask for pre-orders from the website. New requests appear here, newest first.
        </div>
      ) : (
        <div style={{ display: "grid", gap: 12 }}>
          {rows.map((r) => {
            const label = requestStatusLabel(r);
            return (
              <article key={r.id} className="card" style={{ display: "grid", gap: 8 }}>
                <header style={{ display: "flex", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
                  <div>
                    <div style={{ fontWeight: 700 }}>{r.order_number}</div>
                    <div style={{ fontSize: 12, color: "var(--ink-soft)" }}>Asked {formatDateTime(r.created_at)}</div>
                  </div>
                  <div style={{ textAlign: "right" }}>
                    <span className={`pill pill--${label.tone}`}>{label.text}</span>
                    <div style={{ fontWeight: 700, marginTop: 4 }}>{ngn(r.total_ngn)}</div>
                    {r.discount_ngn > 0 && (
                      <div style={{ fontSize: 12, color: "var(--ink-soft)" }}>
                        after {r.discount_label ?? "discount"} −{ngn(r.discount_ngn)}
                      </div>
                    )}
                  </div>
                </header>
                <div style={{ display: "grid", gap: 4, fontSize: 14 }}>
                  <div>
                    <strong>{r.customer_name ?? "Customer"}</strong>
                    {r.customer_phone && <> · {r.customer_phone}</>}
                    {r.customer_email && <span style={{ color: "var(--ink-soft)" }}> · {r.customer_email}</span>}
                  </div>
                  <div>{itemsSummary(r.items)}</div>
                  <div style={{ color: "var(--ink-soft)" }}>
                    Wanted for <strong style={{ color: "var(--ink)" }}>{r.wanted_date ? formatLagosDay(r.wanted_date) : "any day"}</strong>
                    {r.delivery_address && <> · {r.delivery_address}</>}
                    {r.delivery_state && r.delivery_state !== "Lagos" && <> ({r.delivery_state})</>}
                  </div>
                  {r.notes && <div style={{ fontStyle: "italic" }}>“{r.notes}”</div>}
                  {r.preorder_request_status === "accepted" && (
                    <div style={{ color: "var(--ink-soft)", fontSize: 13 }}>
                      Delivery {r.scheduled_delivery_at ? formatDate(r.scheduled_delivery_at) : "—"}
                      {r.pay_by && r.payment_status !== "paid" && <> · must pay by {formatDateTime(r.pay_by)}</>}
                      {r.decided_by_name && <> · accepted by {r.decided_by_name}</>}
                    </div>
                  )}
                  {r.preorder_request_status === "declined" && (
                    <div style={{ color: "var(--ink-soft)", fontSize: 13 }}>
                      {r.decline_reason ? `Reason: ${r.decline_reason}` : "No reason given"}
                      {r.decided_by_name && <> · declined by {r.decided_by_name}</>}
                    </div>
                  )}
                </div>
                <footer style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  {r.preorder_request_status === "requested" && mayDecide && (
                    <>
                      <button type="button" className="btn btn--primary btn--sm" onClick={() => setAccepting(r)}>
                        Accept
                      </button>
                      <button type="button" className="btn btn--subtle btn--sm" onClick={() => setDeclining(r)}>
                        Decline
                      </button>
                    </>
                  )}
                  {r.preorder_request_status !== "requested" && (
                    <button type="button" className="btn btn--subtle btn--sm" onClick={() => void showMessage(r)}>
                      Message for the customer
                    </button>
                  )}
                </footer>
              </article>
            );
          })}
        </div>
      )}

      {accepting && (
        <AcceptDialog
          row={accepting}
          onClose={() => setAccepting(null)}
          onDone={(res) => {
            setAccepting(null);
            setResult(res);
            void load();
          }}
        />
      )}
      {declining && (
        <DeclineDialog
          row={declining}
          onClose={() => setDeclining(null)}
          onDone={(res) => {
            setDeclining(null);
            setResult(res);
            void load();
          }}
        />
      )}
      {result && <ResultDialog result={result} onClose={() => setResult(null)} />}
    </>
  );
}

function NotifyChoice({
  value,
  onChange,
}: {
  value: "whatsapp" | "manual";
  onChange: (v: "whatsapp" | "manual") => void;
}): JSX.Element {
  return (
    <fieldset className="field" style={{ border: 0, padding: 0, margin: 0 }}>
      <legend className="field__label">How should we tell the customer?</legend>
      <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <input type="radio" name="notify" checked={value === "whatsapp"} onChange={() => onChange("whatsapp")} />
        Send it on WhatsApp now
      </label>
      <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <input type="radio" name="notify" checked={value === "manual"} onChange={() => onChange("manual")} />
        I will tell them myself
      </label>
      <p style={{ fontSize: 12, color: "var(--ink-soft)", margin: "4px 0 0" }}>
        Either way you get the message to copy or open in WhatsApp.
      </p>
    </fieldset>
  );
}

function AcceptDialog({
  row,
  onClose,
  onDone,
}: {
  row: PreorderRequestRow;
  onClose: () => void;
  onDone: (r: DecisionResult) => void;
}): JSX.Element {
  const today = lagosToday();
  const [date, setDate] = useState(defaultDeliveryDate(row.wanted_date, today));
  const [pickedWindow, setPickedWindow] = useState<DeliveryWindow>("morning");
  const [notify, setNotify] = useState<"whatsapp" | "manual">("whatsapp");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  // The parts of the day we deliver in on that date (no Sunday mornings). If
  // the one picked is not offered on the new date, fall to the first that is.
  const windows = date ? windowsForDate(date) : [];
  const window_ = windows.includes(pickedWindow) ? pickedWindow : (windows[0] ?? "afternoon");

  async function submit(e: React.FormEvent): Promise<void> {
    e.preventDefault();
    if (!date) return;
    setBusy(true);
    try {
      const res = await api<{ data: DecisionResult }>(`/preorder-requests/${row.id}/accept`, {
        method: "POST",
        body: JSON.stringify({
          delivery_date: date,
          delivery_window: window_,
          notify_method: notify,
          ...(note.trim() ? { note: note.trim() } : {}),
        }),
      });
      toast.success(`${row.order_number} accepted`);
      onDone(res.data);
    } catch {
      // api() already showed the error.
      setBusy(false);
    }
  }

  return (
    <Modal title={`Accept ${row.order_number}`} onClose={onClose}>
      <form onSubmit={(e) => void submit(e)} style={{ display: "grid", gap: 12 }}>
        <p style={{ margin: 0 }}>
          {itemsSummary(row.items)} for {ngn(row.total_ngn)}. The customer then has up to 48 hours to pay (until 6pm the day before delivery, if that is sooner). Any discount is
          worked out again now.
        </p>
        <div className="field">
          <label className="field__label" htmlFor="pr-date">Delivery date</label>
          <input id="pr-date" className="input" type="date" required min={today} value={date} onChange={(e) => setDate(e.target.value)} />
          {row.wanted_date && <span style={{ fontSize: 12, color: "var(--ink-soft)" }}>They asked for {formatLagosDay(row.wanted_date)}.</span>}
        </div>
        <div className="field">
          <label className="field__label" htmlFor="pr-window">Time of day</label>
          <select id="pr-window" className="input" value={window_} onChange={(e) => setPickedWindow(e.target.value as DeliveryWindow)}>
            {windows.map((w) => (
              <option key={w} value={w}>{WINDOW_LABELS[w]}</option>
            ))}
          </select>
          <span style={{ fontSize: 12, color: "var(--ink-soft)" }}>The customer sees this on their order page and in the message.</span>
        </div>
        <NotifyChoice value={notify} onChange={setNotify} />
        <div className="field">
          <label className="field__label" htmlFor="pr-note">Note for the customer (optional)</label>
          <textarea id="pr-note" className="input" rows={2} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} />
        </div>
        <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
          <button type="button" className="btn btn--subtle" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="submit" className="btn btn--primary" disabled={busy || !date}>
            {busy ? "Accepting…" : "Accept request"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

function DeclineDialog({
  row,
  onClose,
  onDone,
}: {
  row: PreorderRequestRow;
  onClose: () => void;
  onDone: (r: DecisionResult) => void;
}): JSX.Element {
  const [reason, setReason] = useState("");
  const [notify, setNotify] = useState<"whatsapp" | "manual">("whatsapp");
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent): Promise<void> {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await api<{ data: DecisionResult }>(`/preorder-requests/${row.id}/decline`, {
        method: "POST",
        body: JSON.stringify({ notify_method: notify, ...(reason.trim() ? { reason: reason.trim() } : {}) }),
      });
      toast.success(`${row.order_number} declined`);
      onDone(res.data);
    } catch {
      setBusy(false);
    }
  }

  return (
    <Modal title={`Decline ${row.order_number}`} onClose={onClose}>
      <form onSubmit={(e) => void submit(e)} style={{ display: "grid", gap: 12 }}>
        <p style={{ margin: 0 }}>Nothing was charged, so nothing is owed. The customer sees the reason on their order page.</p>
        <div className="field">
          <label className="field__label" htmlFor="pr-reason">Reason (optional)</label>
          <textarea
            id="pr-reason"
            className="input"
            rows={2}
            maxLength={500}
            placeholder="No mangoes until March"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
        </div>
        <NotifyChoice value={notify} onChange={setNotify} />
        <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
          <button type="button" className="btn btn--subtle" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="submit" className="btn btn--primary" disabled={busy}>
            {busy ? "Declining…" : "Decline request"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

function ResultDialog({ result, onClose }: { result: DecisionResult; onClose: () => void }): JSX.Element {
  const [copied, setCopied] = useState(false);
  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(result.message.text);
      setCopied(true);
    } catch {
      toast.error("Could not copy. Select the text and copy it by hand.");
    }
  }
  const wa = result.whatsapp;
  return (
    <Modal title={`Message for ${result.order_number}`} onClose={onClose} maxWidth={560}>
      <div style={{ display: "grid", gap: 12 }}>
        {wa?.sent && (
          <div role="status" className="card" style={{ background: "rgba(16,185,129,0.08)", fontWeight: 600 }}>
            Sent on WhatsApp. It is in the customer's chat in the inbox.
          </div>
        )}
        {wa && !wa.sent && (
          <div role="alert" className="card" style={{ background: "rgba(245,158,11,0.10)", fontWeight: 600 }}>
            {wa.problem ?? "Not sent on WhatsApp. Send the message by hand."}
          </div>
        )}
        {!wa && result.notify_method === "manual" && (
          <p style={{ margin: 0 }}>You chose to tell the customer yourself. Copy the message or open it in WhatsApp.</p>
        )}
        <textarea className="input" readOnly rows={9} value={result.message.text} aria-label="Message for the customer" />
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button type="button" className="btn btn--primary btn--sm" onClick={() => void copy()}>
            {copied ? "Copied" : "Copy message"}
          </button>
          {result.message.wa_link ? (
            <a className="btn btn--subtle btn--sm" href={result.message.wa_link} target="_blank" rel="noreferrer">
              Open in WhatsApp
            </a>
          ) : (
            <span style={{ fontSize: 12, color: "var(--ink-soft)" }}>No usable phone number for a WhatsApp link.</span>
          )}
          <a className="btn btn--subtle btn--sm" href={result.message.order_url} target="_blank" rel="noreferrer">
            Customer's order page
          </a>
        </div>
      </div>
    </Modal>
  );
}
