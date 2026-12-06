import { useCallback, useEffect, useRef, useState } from "react";
import { AnimatePresence, motion, useMotionValue } from "framer-motion";
import { Check, ShoppingCart } from "lucide-react";
import { useRouterState } from "@tanstack/react-router";
import { useCart, formatNaira } from "@/lib/cart";
import { clampOffset, type Box } from "@/lib/cart-bubble";

/** Where the customer last left the bubble, kept for this browser tab. */
const POS_KEY = "ms_cart_bubble_pos";
/** Gap kept between the bubble and the edge of the screen. */
const EDGE = 12;
/** How long the "Added" note stays up. */
const CONFIRM_MS = 1800;

function readSavedPos(): { x: number; y: number } | null {
  try {
    const raw = sessionStorage.getItem(POS_KEY);
    if (!raw) return null;
    const p = JSON.parse(raw) as { x?: unknown; y?: unknown };
    return typeof p.x === "number" && typeof p.y === "number" ? { x: p.x, y: p.y } : null;
  } catch {
    return null;
  }
}

/**
 * The cart, always within reach. A round bubble floats over the page on every
 * screen size whenever there is something in the basket. Adding a juice keeps
 * the customer where they are: the bubble confirms it with a short "Added"
 * note and the new count. A tap opens the cart; a drag moves the bubble out of
 * the way of whatever they are reading.
 *
 * Hidden while the cart drawer is open and on checkout, where the order
 * summary is already on the page.
 */
export function FloatingCart() {
  const { count, subtotal, setOpen, open, lastAdded, stockLimitHit } = useCart();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const visible = count > 0 && !open && pathname !== "/checkout";

  // Offset from the resting spot (bottom-right corner), starting from wherever
  // the customer last left the bubble in this tab. The saved place has to be
  // the motion values' FIRST value: framer puts a value back to what it was at
  // render time while it mounts a draggable, so setting it from an effect is
  // undone. (Nothing is read on the server; the bubble is not rendered there.)
  const startRef = useRef<{ x: number; y: number } | null>(null);
  if (startRef.current === null) startRef.current = readSavedPos() ?? { x: 0, y: 0 };
  const x = useMotionValue(startRef.current.x);
  const y = useMotionValue(startRef.current.y);
  const bubbleRef = useRef<HTMLButtonElement>(null);
  const boundsRef = useRef<HTMLDivElement>(null);
  // True from the start of a drag until just after it ends, so the click the
  // browser fires on release does not also open the cart.
  const draggedRef = useRef(false);

  /** Pull the bubble back inside the screen (after a restore, resize or rotate). */
  const keepOnScreen = useCallback(() => {
    const el = bubbleRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const box: Box = { left: r.left, top: r.top, width: r.width, height: r.height };
    const next = clampOffset(
      { x: x.get(), y: y.get() },
      box,
      { width: window.innerWidth, height: window.innerHeight },
      EDGE,
    );
    x.set(next.x);
    y.set(next.y);
  }, [x, y]);

  useEffect(() => {
    if (!visible) return;
    // Wait a frame so the bubble is laid out before measuring it.
    const raf = requestAnimationFrame(keepOnScreen);
    window.addEventListener("resize", keepOnScreen);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", keepOnScreen);
    };
  }, [visible, keepOnScreen]);

  // Short note beside the bubble, on whichever side has room: "Added", or why
  // a tap on "add" did nothing (no more bottles left).
  const [confirm, setConfirm] = useState<{
    at: number;
    /** What the note says. */
    text: string;
    /** The same, as a full sentence for screen readers. */
    spoken: string;
    added: boolean;
    side: "left" | "right";
  } | null>(null);
  const showNote = useCallback(
    (note: { at: number; text: string; spoken: string; added: boolean }) => {
      const r = bubbleRef.current?.getBoundingClientRect();
      const centre = r ? r.left + r.width / 2 : Number.POSITIVE_INFINITY;
      const side = centre < window.innerWidth / 2 ? "right" : "left";
      setConfirm({ ...note, side });
      // Clears only its own note, so an older timer never cuts a newer note short.
      const t = window.setTimeout(
        () => setConfirm((c) => (c?.at === note.at ? null : c)),
        CONFIRM_MS,
      );
      return () => window.clearTimeout(t);
    },
    [],
  );
  const addedAt = lastAdded?.at;
  useEffect(() => {
    if (!lastAdded) return;
    const name = `${lastAdded.product.name} ${lastAdded.size}`;
    return showNote({
      at: lastAdded.at,
      text: `Added · ${name}`,
      spoken: `Added ${name} to your cart.`,
      added: true,
    });
    // Keyed on the add's timestamp: the same juice added twice confirms twice.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [addedAt]);
  const limitAt = stockLimitHit?.at;
  useEffect(() => {
    if (!stockLimitHit) return;
    const n = stockLimitHit.available;
    const name = `${stockLimitHit.product.name} ${stockLimitHit.size}`;
    return showNote({
      at: stockLimitHit.at,
      text: n === 1 ? "Only 1 left, already in your cart" : `Only ${n} left, all in your cart`,
      spoken: `No more ${name} left. ${n === 1 ? "The last bottle is" : `All ${n} bottles are`} already in your cart.`,
      added: false,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [limitAt]);

  return (
    <>
      {/* Screen readers hear the add even though nothing takes focus. */}
      <div role="status" aria-live="polite" className="sr-only">
        {confirm ? `${confirm.spoken} ${count} item${count === 1 ? "" : "s"} in cart.` : ""}
      </div>
      {/* The area the bubble may be dragged within. */}
      <div ref={boundsRef} aria-hidden className="pointer-events-none fixed inset-3 z-40" />
      <AnimatePresence>
        {visible && (
          <motion.button
            ref={bubbleRef}
            type="button"
            style={{ x, y }}
            drag
            dragConstraints={boundsRef}
            dragElastic={0.12}
            dragMomentum={false}
            onDragStart={() => {
              draggedRef.current = true;
            }}
            onDragEnd={() => {
              try {
                sessionStorage.setItem(POS_KEY, JSON.stringify({ x: x.get(), y: y.get() }));
              } catch {
                /* storage unavailable: the bubble still works, it just forgets its place */
              }
              window.setTimeout(() => {
                draggedRef.current = false;
              }, 0);
            }}
            onClick={() => {
              if (draggedRef.current) return;
              setOpen(true);
            }}
            initial={{ opacity: 0, scale: 0.6 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.6 }}
            whileDrag={{ scale: 1.08 }}
            transition={{ type: "spring", damping: 22, stiffness: 280 }}
            className="fixed bottom-5 right-5 z-40 flex h-16 w-16 touch-none select-none flex-col items-center justify-center rounded-full bg-[color:var(--brand)] text-white shadow-[0_10px_30px_-6px_rgba(20,20,10,0.45)] cursor-grab active:cursor-grabbing focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--brand-orange)]"
            aria-label={`Open cart: ${count} item${count === 1 ? "" : "s"}, ${formatNaira(subtotal)}. Drag to move.`}
          >
            <span className="relative grid h-6 w-6 place-items-center">
              <ShoppingCart className="h-5 w-5" aria-hidden />
              <motion.span
                // Re-keyed on count so the badge pops each time it changes.
                key={count}
                initial={{ scale: 1.5 }}
                animate={{ scale: 1 }}
                className="absolute -top-2 -right-2.5 grid h-5 min-w-5 place-items-center rounded-full bg-[color:var(--brand-orange)] px-1 text-[10px] font-bold"
              >
                {count}
              </motion.span>
            </span>
            <span className="mt-0.5 text-[10px] font-bold leading-none tabular-nums">
              {formatNaira(subtotal)}
            </span>

            <AnimatePresence>
              {confirm && (
                <motion.span
                  key={confirm.at}
                  aria-hidden
                  initial={{ opacity: 0, scale: 0.9 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.9 }}
                  className={`pointer-events-none absolute top-1/2 -translate-y-1/2 inline-flex max-w-[min(15rem,60vw)] items-center gap-1.5 whitespace-nowrap rounded-full bg-white px-3 py-2 text-xs font-semibold text-[color:var(--brand)] shadow-lg ${
                    confirm.side === "left" ? "right-full mr-2" : "left-full ml-2"
                  }`}
                >
                  {confirm.added && (
                    <Check className="h-3.5 w-3.5 shrink-0 text-[color:var(--brand-orange)]" />
                  )}
                  <span className="truncate">{confirm.text}</span>
                </motion.span>
              )}
            </AnimatePresence>
          </motion.button>
        )}
      </AnimatePresence>
    </>
  );
}
