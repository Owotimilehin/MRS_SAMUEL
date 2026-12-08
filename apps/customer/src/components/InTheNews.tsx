import { Link } from "@tanstack/react-router";
import { ArrowRight, ArrowUpRight, Newspaper } from "lucide-react";
import { motion } from "framer-motion";
import type { BlogPostSummary } from "@/lib/api/mappers";
import { formatPressDate, publishedCoverage, type PressCoverage } from "@/lib/press";

/**
 * "In the news" — the latest press coverage, linking to our own blog post
 * about it (main action) and to the outlet's article (secondary).
 * Shows only coverage whose blog post is already published, so it never
 * links to a 404.
 */
export function InTheNews({ posts }: { posts: BlogPostSummary[] }) {
  const [item, ...more] = publishedCoverage(posts.map((p) => p.slug));
  if (!item) return null;
  const [main, inset] = item.photos;

  return (
    <section
      aria-labelledby="in-the-news-title"
      className="px-5 sm:px-10 py-16 sm:py-20 max-w-6xl mx-auto"
    >
      <motion.div
        initial={{ opacity: 0, y: 20 }}
        whileInView={{ opacity: 1, y: 0 }}
        viewport={{ once: true }}
        transition={{ duration: 0.5 }}
        className="grid grid-cols-1 lg:grid-cols-[1.15fr_1fr] overflow-hidden rounded-[2rem] bg-white ring-1 ring-black/5 shadow-sm"
      >
        {/* Photos: stacked on top on mobile, left half on desktop. */}
        <div className="relative aspect-[3/2] lg:aspect-auto lg:min-h-[440px] bg-[color:var(--cream)]">
          <img
            src={main.src}
            alt={main.alt}
            width={main.width}
            height={main.height}
            loading="lazy"
            decoding="async"
            className="absolute inset-0 h-full w-full object-cover"
          />
          <div
            className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/35 via-transparent to-transparent"
            aria-hidden
          />
          <span className="absolute left-4 top-4 inline-flex items-center gap-1.5 rounded-full bg-white/95 px-3 py-1.5 text-[11px] font-bold uppercase tracking-[0.16em] text-[color:var(--brand)] shadow-sm">
            <Newspaper className="h-3.5 w-3.5 text-[color:var(--brand-orange)]" aria-hidden />
            {item.outlet}
          </span>
          {inset && (
            <img
              src={inset.src}
              alt={inset.alt}
              width={inset.width}
              height={inset.height}
              loading="lazy"
              decoding="async"
              className="absolute bottom-4 right-4 hidden sm:block w-[38%] max-w-[220px] aspect-[3/2] rounded-2xl object-cover ring-4 ring-white shadow-xl rotate-[2deg]"
            />
          )}
        </div>

        <div className="flex flex-col justify-center p-7 sm:p-10 lg:p-12">
          <div className="flex items-center gap-3 text-[11px] font-bold uppercase tracking-[0.22em] text-[color:var(--brand-orange)]">
            <span className="h-px w-6 bg-[color:var(--brand-orange)]/60" aria-hidden /> In the news
          </div>
          <p className="mt-4 text-sm text-[color:var(--brand)]/65">
            As covered by{" "}
            <span className="font-semibold text-[color:var(--brand)]">{item.outlet}</span>
            {item.date && " · "}
            {item.date && <time dateTime={item.date}>{formatPressDate(item.date)}</time>}
          </p>
          <h2
            id="in-the-news-title"
            className="mt-2 font-display text-3xl sm:text-4xl font-semibold leading-[1.08] tracking-tight text-[color:var(--brand)]"
          >
            {item.title}
          </h2>
          <p className="mt-4 text-[15px] leading-relaxed text-[color:var(--brand)]/75">
            {item.summary}
          </p>
          <div className="mt-7 flex flex-wrap items-center gap-x-6 gap-y-4">
            <Link
              to="/blog/$slug"
              params={{ slug: item.blogSlug }}
              className="group inline-flex min-h-11 items-center gap-2 rounded-full bg-[color:var(--brand)] px-6 py-3 text-sm font-semibold text-white hover:opacity-90 transition"
            >
              Read more on our blog
              <ArrowRight className="h-4 w-4 transition group-hover:translate-x-0.5" aria-hidden />
            </Link>
            <a
              href={item.url}
              target="_blank"
              rel="noopener"
              className="inline-flex min-h-11 items-center gap-1 text-sm font-semibold text-[color:var(--brand-orange)] underline-offset-4 hover:underline"
            >
              Read on {item.outlet}
              <ArrowUpRight className="h-4 w-4" aria-hidden />
              <span className="sr-only">(opens in a new tab)</span>
            </a>
          </div>
        </div>
      </motion.div>

      {more.length > 0 && (
        <ul className="mt-6 grid grid-cols-1 gap-6 md:grid-cols-2">
          {more.map((c) => (
            <li key={c.url} className={more.length === 1 ? "md:col-span-2" : undefined}>
              <CoverageCard item={c} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** A smaller card for each further outlet: photo, outlet, headline, summary, links. */
function CoverageCard({ item }: { item: PressCoverage }) {
  const photo = item.photos[0];
  return (
    <motion.article
      initial={{ opacity: 0, y: 20 }}
      whileInView={{ opacity: 1, y: 0 }}
      viewport={{ once: true }}
      transition={{ duration: 0.5, delay: 0.1 }}
      className="grid h-full grid-cols-1 overflow-hidden rounded-[1.5rem] bg-white ring-1 ring-black/5 shadow-sm sm:grid-cols-[0.9fr_1.1fr] lg:grid-cols-[1.15fr_1fr]"
    >
      <div className="relative aspect-[3/2] sm:aspect-auto sm:min-h-[260px] bg-[color:var(--cream)]">
        <img
          src={photo.src}
          alt={photo.alt}
          width={photo.width}
          height={photo.height}
          loading="lazy"
          decoding="async"
          className="absolute inset-0 h-full w-full object-cover"
        />
        <span className="absolute left-4 top-4 inline-flex items-center gap-1.5 rounded-full bg-white/95 px-3 py-1.5 text-[11px] font-bold uppercase tracking-[0.16em] text-[color:var(--brand)] shadow-sm">
          <Newspaper className="h-3.5 w-3.5 text-[color:var(--brand-orange)]" aria-hidden />
          {item.outlet}
        </span>
      </div>
      <div className="flex flex-col justify-center p-6 sm:p-8">
        <p className="text-sm text-[color:var(--brand)]/65">
          Also covered by <span className="font-semibold text-[color:var(--brand)]">{item.outlet}</span>
          {item.date && " · "}
          {item.date && <time dateTime={item.date}>{formatPressDate(item.date)}</time>}
        </p>
        <h3 className="mt-2 font-display text-2xl sm:text-3xl font-semibold leading-[1.1] tracking-tight text-[color:var(--brand)]">
          {item.title}
        </h3>
        <p className="mt-3 text-[15px] leading-relaxed text-[color:var(--brand)]/75">{item.summary}</p>
        <div className="mt-5 flex flex-wrap items-center gap-x-6 gap-y-3">
          <Link
            to="/blog/$slug"
            params={{ slug: item.blogSlug }}
            className="group inline-flex min-h-11 items-center gap-2 rounded-full bg-[color:var(--brand)] px-5 py-2.5 text-sm font-semibold text-white hover:opacity-90 transition"
          >
            Read more on our blog
            <ArrowRight className="h-4 w-4 transition group-hover:translate-x-0.5" aria-hidden />
          </Link>
          <a
            href={item.url}
            target="_blank"
            rel="noopener"
            className="inline-flex min-h-11 items-center gap-1 text-sm font-semibold text-[color:var(--brand-orange)] underline-offset-4 hover:underline"
          >
            Read on {item.outlet}
            <ArrowUpRight className="h-4 w-4" aria-hidden />
            <span className="sr-only">(opens in a new tab)</span>
          </a>
        </div>
      </div>
    </motion.article>
  );
}
