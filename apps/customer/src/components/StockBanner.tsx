import { useState } from "react";
import type { Size } from "@/lib/visuals";
import type { StockSummary, StockStatus } from "@/lib/stock-summary";

export type { StockSummary, StockStatus } from "@/lib/stock-summary";
export { deriveStockSummary } from "@/lib/stock-summary";

interface StockBannerProps {
  summary: StockSummary;
}

const SIZE_LABELS: Record<Size, string> = {
  "650ml": "650ml",
  "330ml": "330ml",
};

function inStockSizes(summary: StockSummary): Size[] {
  return (Object.entries(summary) as [Size, StockStatus][])
    .filter(([, status]) => status === "in_stock")
    .map(([size]) => size);
}

/** Pure message-assembly function: maps each in-stock size to its text for
 *  testing. A sold-out size gets no message (nothing to promise). */
export function buildBannerMessages(summary: StockSummary): Partial<Record<Size, string>> {
  const messages: Partial<Record<Size, string>> = {};
  for (const size of inStockSizes(summary)) {
    messages[size] = `${SIZE_LABELS[size]} ready for same-day delivery`;
  }
  return messages;
}

export function StockBanner({ summary }: StockBannerProps) {
  const [dismissed, setDismissed] = useState(false);
  if (dismissed) return null;

  const inStock = inStockSizes(summary);
  if (inStock.length === 0) return null;

  const message = `${inStock.map((s) => SIZE_LABELS[s]).join(" & ")} ready for same-day delivery`;

  return (
    <div
      className="relative z-20 bg-[color:var(--brand)] text-white text-[13px] font-medium text-center px-12 py-2.5 leading-snug"
      role="status"
      aria-live="polite"
    >
      <span>{message}</span>
      <button
        onClick={() => setDismissed(true)}
        aria-label="Dismiss stock banner"
        className="absolute right-1 top-1/2 -translate-y-1/2 grid h-10 w-10 place-items-center opacity-70 hover:opacity-100 transition-opacity"
      >
        <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
          <path d="M1 1l12 12M13 1L1 13" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
        </svg>
      </button>
    </div>
  );
}
