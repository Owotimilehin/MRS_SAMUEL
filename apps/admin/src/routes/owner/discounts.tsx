/**
 * Owner screen "Discounts" (website updates Dec 2026, track C): the rules that
 * take money off an order. Exactly one rule applies to an order: the one that
 * takes the most off. Needs discounts.manage (owner by default); every change
 * is written to the audit log by the API.
 */
import { useEffect, useState, type FormEvent } from "react";
import { DISCOUNT_KINDS, discountHeadline, discountRuleProblems, type DiscountKind } from "@ms/shared";
import { Shell } from "../../components/Shell.js";
import { Modal } from "../../components/Modal.js";
import { api, ApiError, humanizeError } from "../../lib/api.js";
import { InlineLoader } from "../../components/Spinner.js";
import { StatHero } from "../../components/StatHero.js";

interface Rule {
  id: string;
  name: string;
  kind: DiscountKind;
  minBottles: number;
  percentOff: number | null;
  amountOffNgn: number | null;
  freeBottles: number | null;
  appliesOnline: boolean;
  appliesChat: boolean;
  appliesTill: boolean;
  isActive: boolean;
  startsAt: string | null;
  endsAt: string | null;
  createdAt: string;
}

const KIND_LABEL: Record<DiscountKind, string> = {
  percent: "Percentage off",
  amount: "Naira off",
  free_bottle: "Free bottles",
};

const LAGOS_MS = 3_600_000; // UTC+1, no daylight saving

/** Lagos calendar date (YYYY-MM-DD) of an instant. */
function lagosDay(iso: string): string {
  return new Date(Date.parse(iso) + LAGOS_MS).toISOString().slice(0, 10);
}
/** Start of a Lagos day, as an ISO instant. */
function dayStartIso(day: string): string {
  return new Date(`${day}T00:00:00+01:00`).toISOString();
}
/** End of a Lagos day (the start of the next one), as an ISO instant. */
function dayEndIso(day: string): string {
  return new Date(Date.parse(`${day}T00:00:00+01:00`) + 86_400_000).toISOString();
}
/** The last day a rule runs, from its exclusive end instant. */
function lastDay(endsAt: string): string {
  return lagosDay(new Date(Date.parse(endsAt) - 1).toISOString());
}
function prettyDay(day: string): string {
  return new Date(`${day}T12:00:00+01:00`).toLocaleDateString("en-NG", { day: "numeric", month: "short", year: "numeric", timeZone: "Africa/Lagos" });
}

function datesLabel(r: Rule): string {
  if (!r.startsAt && !r.endsAt) return "Always";
  if (r.startsAt && r.endsAt) return `${prettyDay(lagosDay(r.startsAt))} to ${prettyDay(lastDay(r.endsAt))}`;
  if (r.startsAt) return `From ${prettyDay(lagosDay(r.startsAt))}`;
  return `Until ${prettyDay(lastDay(r.endsAt!))}`;
}

function channelsLabel(r: Rule): string {
  const on = [r.appliesOnline && "Website", r.appliesChat && "WhatsApp chat"].filter(Boolean);
  return on.length ? on.join(" · ") : "Nowhere";
}

/** Switched on and inside its dates right now. */
function isLiveNow(r: Rule): boolean {
  const t = Date.now();
  return r.isActive && (!r.startsAt || Date.parse(r.startsAt) <= t) && (!r.endsAt || Date.parse(r.endsAt) > t);
}

export function DiscountsPage(): JSX.Element {
  const [rows, setRows] = useState<Rule[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showNew, setShowNew] = useState(false);
  const [editing, setEditing] = useState<Rule | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  async function load(): Promise<void> {
    setLoading(true);
    try {
      const res = await api<{ data: Rule[] }>(`/discounts`);
      setRows(res.data);
      setError(null);
    } catch (err) {
      setError(humanizeError(err));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  async function patch(r: Rule, body: Record<string, unknown>): Promise<void> {
    setBusyId(r.id);
    try {
      await api(`/discounts/${r.id}`, { method: "PATCH", body: JSON.stringify(body) });
      await load();
    } catch (err) {
      setError(humanizeError(err));
    } finally {
      setBusyId(null);
    }
  }

  async function remove(r: Rule): Promise<void> {
    if (!window.confirm(`Delete the "${r.name}" discount? Orders that already have it keep it.`)) return;
    setBusyId(r.id);
    try {
      await api(`/discounts/${r.id}`, { method: "DELETE" });
      await load();
    } catch (err) {
      setError(humanizeError(err));
    } finally {
      setBusyId(null);
    }
  }

  const live = rows.filter(isLiveNow);

  return (
    <Shell
      title="Discounts"
      crumb="Products"
      actions={
        <button type="button" className="btn btn--primary btn--sm" onClick={() => setShowNew(true)}>
          + New discount
        </button>
      }
    >
      <StatHero
        eyebrow="Products"
        title="Discounts"
        sub="Money off for customers who buy more. Only one discount applies to an order: the one that takes the most off."
        loading={loading}
        chips={[
          { label: "Running now", value: live.length, tone: live.length > 0 ? "good" : "default" },
          { label: "Switched off", value: rows.filter((r) => !r.isActive).length },
          { label: "On the website", value: live.filter((r) => r.appliesOnline).length },
          { label: "In WhatsApp chat", value: live.filter((r) => r.appliesChat).length },
        ]}
      />

      {error && rows.length > 0 && (
        <div className="card" style={{ borderColor: "rgba(220,38,38,0.25)", color: "var(--danger)", marginBottom: 16 }}>
          {error}
        </div>
      )}

      {loading ? (
        <InlineLoader />
      ) : error && rows.length === 0 ? (
        <div className="empty" style={{ display: "grid", gap: 12, justifyItems: "center" }}>
          <div className="empty__title">We couldn't load the discounts</div>
          <div style={{ maxWidth: 420 }}>{error}</div>
          <button type="button" className="btn btn--primary btn--sm" onClick={() => void load()}>
            Try again
          </button>
        </div>
      ) : rows.length === 0 ? (
        <div className="empty">
          <div className="empty__title">No discounts yet</div>
          Click "New discount" to give customers money off when they buy more bottles.
        </div>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Name customers see</th>
                <th>Gives</th>
                <th>From</th>
                <th>Where</th>
                <th>Dates</th>
                <th>Status</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id}>
                  <td style={{ fontWeight: 600 }}>{r.name}</td>
                  <td>{discountHeadline(r)}</td>
                  <td style={{ color: "var(--ink-soft)" }}>
                    {r.minBottles} bottle{r.minBottles === 1 ? "" : "s"}
                  </td>
                  <td style={{ color: "var(--ink-soft)" }}>{channelsLabel(r)}</td>
                  <td style={{ color: "var(--ink-soft)" }}>{datesLabel(r)}</td>
                  <td>
                    {isLiveNow(r) ? (
                      <span className="pill pill--success">Running</span>
                    ) : r.isActive ? (
                      <span className="pill">Not in its dates</span>
                    ) : (
                      <span className="pill">Off</span>
                    )}
                  </td>
                  <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                    <button type="button" className="btn btn--subtle btn--sm" style={{ marginRight: 6 }} onClick={() => setEditing(r)}>
                      Edit
                    </button>
                    <button
                      type="button"
                      className={r.isActive ? "btn btn--subtle btn--sm" : "btn btn--primary btn--sm"}
                      disabled={busyId === r.id}
                      onClick={() => void patch(r, { is_active: !r.isActive })}
                      style={{ marginRight: 6 }}
                    >
                      {busyId === r.id ? "…" : r.isActive ? "Switch off" : "Switch on"}
                    </button>
                    <button type="button" className="btn btn--subtle btn--sm" disabled={busyId === r.id} onClick={() => void remove(r)}>
                      Delete
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {showNew && <DiscountForm mode="create" onClose={() => setShowNew(false)} onSaved={() => { setShowNew(false); void load(); }} />}
      {editing && <DiscountForm mode="edit" rule={editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); void load(); }} />}
    </Shell>
  );
}

function DiscountForm({ mode, rule, onClose, onSaved }: { mode: "create" | "edit"; rule?: Rule; onClose: () => void; onSaved: () => void }): JSX.Element {
  const [name, setName] = useState(rule?.name ?? "");
  const [kind, setKind] = useState<DiscountKind>(rule?.kind ?? "percent");
  const [minBottles, setMinBottles] = useState(rule ? String(rule.minBottles) : "3");
  const [percent, setPercent] = useState(rule?.percentOff != null ? String(rule.percentOff) : "");
  const [amount, setAmount] = useState(rule?.amountOffNgn != null ? String(rule.amountOffNgn) : "");
  const [free, setFree] = useState(rule?.freeBottles != null ? String(rule.freeBottles) : "1");
  const [online, setOnline] = useState(rule ? rule.appliesOnline : true);
  const [chat, setChat] = useState(rule ? rule.appliesChat : true);
  const [active, setActive] = useState(rule ? rule.isActive : true);
  const [startDay, setStartDay] = useState(rule?.startsAt ? lagosDay(rule.startsAt) : "");
  const [endDay, setEndDay] = useState(rule?.endsAt ? lastDay(rule.endsAt) : "");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const num = (s: string): number | null => (s.trim() === "" ? null : Number(s));

  async function submit(e: FormEvent): Promise<void> {
    e.preventDefault();
    const fields = {
      name: name.trim(),
      kind,
      minBottles: Number(minBottles),
      percentOff: kind === "percent" ? num(percent) : null,
      amountOffNgn: kind === "amount" ? num(amount) : null,
      freeBottles: kind === "free_bottle" ? num(free) : null,
      startsAt: startDay ? dayStartIso(startDay) : null,
      endsAt: endDay ? dayEndIso(endDay) : null,
    };
    const problems = discountRuleProblems(fields);
    if (problems.length > 0) {
      setError(problems[0]!);
      return;
    }
    setSubmitting(true);
    setError(null);
    const payload = {
      name: fields.name,
      kind,
      min_bottles: fields.minBottles,
      percent_off: fields.percentOff,
      amount_off_ngn: fields.amountOffNgn,
      free_bottles: fields.freeBottles,
      applies_online: online,
      applies_chat: chat,
      is_active: active,
      starts_at: fields.startsAt,
      ends_at: fields.endsAt,
    };
    try {
      if (mode === "create") {
        await api(`/discounts`, { method: "POST", body: JSON.stringify(payload) });
      } else if (rule) {
        await api(`/discounts/${rule.id}`, { method: "PATCH", body: JSON.stringify(payload) });
      }
      onSaved();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : humanizeError(err));
      setSubmitting(false);
    }
  }

  return (
    <Modal title={mode === "create" ? "New discount" : `Edit · ${rule?.name}`} onClose={onClose} maxWidth={620}>
      <form onSubmit={submit} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <div className="field">
          <label className="field__label">Name customers see</label>
          <input className="input" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} placeholder="Bulk 5% off" required />
          <span className="field__hint">Shown in the cart, at checkout and on the order page.</span>
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
          <div className="field">
            <label className="field__label">Kind</label>
            <select className="input" value={kind} onChange={(e) => setKind(e.target.value as DiscountKind)}>
              {DISCOUNT_KINDS.map((k) => (
                <option key={k} value={k}>
                  {KIND_LABEL[k]}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label className="field__label">From how many bottles</label>
            <input className="input" type="number" min={1} value={minBottles} onChange={(e) => setMinBottles(e.target.value)} required />
          </div>
        </div>
        {kind === "percent" && (
          <div className="field">
            <label className="field__label">Percentage off</label>
            <input className="input" type="number" min={1} max={100} value={percent} onChange={(e) => setPercent(e.target.value)} placeholder="5" required />
            <span className="field__hint">Taken off the juice total, rounded down to the naira.</span>
          </div>
        )}
        {kind === "amount" && (
          <div className="field">
            <label className="field__label">Naira off (₦)</label>
            <input className="input" type="number" min={1} value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="1000" required />
            <span className="field__hint">Never more than the juice total.</span>
          </div>
        )}
        {kind === "free_bottle" && (
          <div className="field">
            <label className="field__label">Free bottles</label>
            <input className="input" type="number" min={1} value={free} onChange={(e) => setFree(e.target.value)} required />
            <span className="field__hint">The cheapest bottles in the order are free.</span>
          </div>
        )}
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
          <div className="field">
            <label className="field__label">Starts (optional)</label>
            <input className="input" type="date" value={startDay} onChange={(e) => setStartDay(e.target.value)} />
            <span className="field__hint">From the start of this day, Lagos time.</span>
          </div>
          <div className="field">
            <label className="field__label">Ends (optional)</label>
            <input className="input" type="date" value={endDay} min={startDay || undefined} onChange={(e) => setEndDay(e.target.value)} />
            <span className="field__hint">Runs to the end of this day, Lagos time.</span>
          </div>
        </div>
        <fieldset style={{ border: 0, padding: 0, margin: 0, display: "grid", gap: 6 }}>
          <legend className="field__label" style={{ padding: 0 }}>
            Where it applies
          </legend>
          <label style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 14 }}>
            <input type="checkbox" checked={online} onChange={(e) => setOnline(e.target.checked)} /> Website
          </label>
          <label style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 14 }}>
            <input type="checkbox" checked={chat} onChange={(e) => setChat(e.target.checked)} /> WhatsApp chat orders
          </label>
          <label style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 14, color: "var(--ink-soft)" }}>
            <input type="checkbox" checked={rule?.appliesTill ?? false} disabled /> Shop till
            <span className="field__hint" style={{ margin: 0 }}>Arrives with the new till</span>
          </label>
        </fieldset>
        <label style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 14 }}>
          <input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} /> Switched on
        </label>
        {error && <div className="field__error">{error}</div>}
        <button type="submit" className="btn btn--primary btn--block" disabled={submitting}>
          {submitting ? "Saving…" : mode === "create" ? "Create discount" : "Save changes"}
        </button>
      </form>
    </Modal>
  );
}
