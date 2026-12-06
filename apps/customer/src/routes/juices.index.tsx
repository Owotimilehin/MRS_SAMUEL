import { useMemo, useState } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { getFruitFor } from "@/lib/visuals";
import { fetchProducts } from "@/lib/api/server-fns";
import { sortByStock650 } from "@/lib/stock-summary";
import { SiteShell } from "@/components/SiteShell";
import { PageHero } from "@/components/PageHero";
import { ShoppingCart } from "lucide-react";
import { motion } from "framer-motion";
import { useCart, quickAddSize } from "@/lib/cart";
import { isOutOfSeason, isSoldOut, preorderRequestHref } from "@/lib/stock-rule";
import type { Product } from "@/lib/api/mappers";
import clusterTropical from "@/assets/decor/cluster-tropical.webp";
import { seo, breadcrumbLd } from "@/lib/seo";
import { IMG_SIZE, webpSrc } from "@/lib/media";

export const Route = createFileRoute("/juices/")({
  head: () =>
    seo({
      title: "Fresh Juice Menu — Pineapple, Ginger, Green Juice | Mrs. Samuel",
      description:
        "Every cold-pressed Mrs. Samuel juice: pineapple-ginger, orange, guava, green juice and more. Pressed fresh in Lagos, no added sugar.",
      path: "/juices",
      jsonLd: [breadcrumbLd([{ name: "Home", path: "/" }, { name: "Our Juices", path: "/juices" }])],
    }),
  loader: async () => ({ products: await fetchProducts() }),
  component: Page,
});

function Page() {
  const { products } = Route.useLoaderData();
  const { add } = useCart();
  const [filter, setFilter] = useState<"All" | "Classic" | "Special">("All");
  const [ingFilter, setIngFilter] = useState<string | null>(null);

  const allIngredients = useMemo(() => {
    const s = new Set<string>();
    products.forEach((p) => p.ingredients.forEach((i) => s.add(i)));
    return Array.from(s).sort();
  }, [products]);

  const matches = (p: Product): boolean => {
    if (filter !== "All" && p.category !== filter) return false;
    if (ingFilter && !p.ingredients.includes(ingFilter)) return false;
    return true;
  };
  // Seasonal juices live only in their own section below the main grid.
  const list = sortByStock650(products.filter((p) => !p.isSeasonal && matches(p)));
  // In-season blends first, out-of-season ones after.
  const seasonal = products
    .filter((p) => p.isSeasonal && matches(p))
    .sort((a, b) => Number(isOutOfSeason(a)) - Number(isOutOfSeason(b)));

  return (
    <SiteShell>
      <PageHero
        eyebrow="Our Juices"
        title={<>Twenty flavours.<br /><span className="text-[color:var(--brand-orange)]">One promise.</span></>}
        subtitle="Real fruit, cold-pressed in Lagos. Nothing added — not sugar, not water, not preservatives. Pick a bottle by mood, by ingredient, or by what your body's asking for today."
        decor={clusterTropical}
        accent="#fdc651"
      />

      <section className="px-5 sm:px-10 max-w-7xl mx-auto pb-20">
        {/* Category filter */}
        <div className="flex flex-wrap items-center gap-2 mb-6">
          {(["All", "Classic", "Special"] as const).map((c) => (
            <button
              key={c}
              onClick={() => setFilter(c)}
              className={`rounded-full px-4 py-2 text-sm font-semibold transition ${
                filter === c
                  ? "bg-[color:var(--brand)] text-white"
                  : "bg-white text-[color:var(--brand)] ring-1 ring-black/5 hover:bg-black/5"
              }`}
            >
              {c}
            </button>
          ))}
        </div>

        {/* Ingredient chips */}
        <div className="mb-10 flex flex-wrap gap-2">
          <button
            onClick={() => setIngFilter(null)}
            className={`text-xs rounded-full px-3 py-1.5 font-semibold transition ${
              ingFilter === null ? "bg-[color:var(--brand-orange)] text-white" : "bg-white/70 text-[color:var(--brand)]/70 hover:bg-white"
            }`}
          >
            All ingredients
          </button>
          {allIngredients.map((i) => (
            <button
              key={i}
              onClick={() => setIngFilter(i === ingFilter ? null : i)}
              className={`text-xs rounded-full px-3 py-1.5 font-medium transition ${
                ingFilter === i ? "bg-[color:var(--brand-orange)] text-white" : "bg-white/70 text-[color:var(--brand)]/70 hover:bg-white"
              }`}
            >
              {i}
            </button>
          ))}
        </div>

        {list.length === 0 && seasonal.length === 0 && (
          <p className="text-center text-[color:var(--brand)]/60 py-12">No juices match that combination — try removing a filter.</p>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-5 sm:gap-6">
          {list.map((p, i) => (
            <JuiceCard key={p.id} p={p} i={i} onAdd={() => add(p, quickAddSize(p))} />
          ))}
        </div>

        {/* Seasonal Blends: juices made only while their fruit is in season.
            In-season ones are ordered as normal; out-of-season ones are greyed
            and cannot be added. They never also appear in the grid above. */}
        {seasonal.length > 0 && (
          <div className="mt-16">
            <h2 className="font-display text-3xl sm:text-4xl font-semibold text-[color:var(--brand)]">Seasonal Blends</h2>
            <p className="mt-2 mb-6 text-sm text-[color:var(--brand)]/70">
              Made only while the fruit is in season.
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-5 sm:gap-6">
              {seasonal.map((p, i) => (
                <JuiceCard key={p.id} p={p} i={i} onAdd={() => add(p, quickAddSize(p))} />
              ))}
            </div>
          </div>
        )}
      </section>
    </SiteShell>
  );
}

/** One juice in the menu grid. Sold out: a disabled "Sold out" pill and a
 *  pre-order request link. Out of season: greyed, "Out of season", no add. */
function JuiceCard({ p, i, onAdd }: { p: Product; i: number; onAdd: () => void }) {
  const outOfSeason = isOutOfSeason(p);
  const soldOut = isSoldOut(p);
  return (
    <motion.div
      initial={{ opacity: 0, y: 20 }}
      whileInView={{ opacity: 1, y: 0 }}
      viewport={{ once: true, margin: "-50px" }}
      transition={{ duration: 0.45, delay: (i % 4) * 0.05 }}
    >
      <Link
        to="/juices/$id"
        params={{ id: p.id }}
        className="group flex flex-col overflow-hidden rounded-[1.25rem] bg-white shadow-[0_2px_12px_rgba(20,20,10,0.06)] ring-1 ring-black/5 transition-shadow hover:shadow-[0_18px_45px_-10px_rgba(20,20,10,0.18)]"
      >
        <div
          className={`relative h-64 w-full overflow-hidden ${outOfSeason ? "grayscale opacity-60" : ""}`}
          style={{ background: p.palette.surface }}
        >
          {p.category === "Special" && (
            <span
              className="absolute top-3 left-3 z-20 rounded-full px-2.5 py-1 text-[10px] font-bold uppercase tracking-[0.15em] text-white"
              style={{ background: p.palette.accent }}
            >
              Special
            </span>
          )}
          <span
            aria-hidden
            className="pointer-events-none absolute inset-0 z-0"
            style={{ background: `radial-gradient(120% 80% at 50% 100%, ${p.palette.accent}22 0%, transparent 60%)` }}
          />
          <img src={webpSrc(p.image)} alt={p.name} width={IMG_SIZE.bottle.width} height={IMG_SIZE.bottle.height} loading="lazy" className="absolute left-3 sm:left-4 bottom-3 h-[92%] w-auto object-contain object-bottom drop-shadow-[0_18px_22px_rgba(40,20,10,0.22)] z-10 transition-transform group-hover:scale-105" />
          <img src={getFruitFor(p.id, p.cluster)} alt="" aria-hidden width={IMG_SIZE.fruit.width} height={IMG_SIZE.fruit.height} loading="lazy" className="absolute right-3 bottom-3 w-[48%] max-w-[150px] object-contain object-bottom drop-shadow-[0_14px_18px_rgba(40,20,10,0.20)] z-[5] pointer-events-none transition-transform duration-500 group-hover:translate-y-[-4px]" />
        </div>
        <div className="flex flex-col gap-3 p-5">
          <div>
            <h3 className="font-display text-[19px] font-semibold leading-tight text-[color:var(--brand)]">{p.name}</h3>
            <p className="mt-1 text-[13px] leading-snug text-[color:var(--brand)]/65 line-clamp-2">{p.tagline}</p>
          </div>
          {outOfSeason ? (
            <div className="mt-1">
              <span className="inline-block rounded-full bg-black/10 px-3 py-1.5 text-xs font-semibold text-[color:var(--brand)]/70">
                Out of season
              </span>
              <p className="mt-1.5 text-xs text-[color:var(--brand)]/60">Back when the fruit is.</p>
            </div>
          ) : (
          <div className="mt-1 flex items-center justify-between">
            <div className="font-display text-xl font-semibold" style={{ color: p.palette.accent }}>
              ₦{p.prices[quickAddSize(p)].toLocaleString("en-NG")}
            </div>
            {soldOut ? (
              <div className="flex flex-col items-end gap-1">
                <button
                  type="button"
                  disabled
                  className="rounded-full bg-black/10 px-3 py-1.5 text-xs font-semibold text-[color:var(--brand)]/60 cursor-not-allowed"
                >
                  Sold out
                </button>
                <button
                  type="button"
                  onClick={(e) => {
                    // The whole card is a link to the juice; this goes to the request form instead.
                    e.preventDefault();
                    e.stopPropagation();
                    window.location.assign(preorderRequestHref(p.id));
                  }}
                  className="text-xs font-semibold underline underline-offset-2 text-[color:var(--brand)] hover:text-[color:var(--brand-orange)]"
                >
                  Request a pre-order
                </button>
              </div>
            ) : (
            <button
              type="button"
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                onAdd();
              }}
              className="grid h-10 w-10 place-items-center rounded-full text-white transition hover:scale-105 active:scale-95"
              style={{ background: p.palette.accent }}
              aria-label={`Add ${p.name} to cart`}
            >
              <ShoppingCart className="h-4 w-4" />
            </button>
            )}
          </div>
          )}
        </div>
      </Link>
    </motion.div>
  );
}
