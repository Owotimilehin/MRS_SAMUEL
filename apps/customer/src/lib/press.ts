/**
 * Creators and press who have featured Mrs. Samuel. Rendered on the home
 * page as server-side text + links (crawlable, unlike Instagram embeds).
 *
 * Rules: link to the public post (no share-tracking query params like
 * ?srtk= / ?xtok=), describe it in our own neutral words — never invent a
 * quote — and only list third parties (not our own reels).
 * When a creator also writes about us on a website/blog/YouTube, add that
 * URL too: those are the links that count for Google.
 */
export interface Feature {
  name: string;
  handle: string;
  url: string;
  /** Our one-line description of the feature. */
  blurb: string;
}

export const FEATURES: Feature[] = [
  {
    name: "Cook with Mimii",
    handle: "cookwith_mimii",
    url: "https://www.instagram.com/reel/DcVbJdTo_bo/",
    blurb: "A Lagos food and lifestyle creator's pick for natural fruit juice, in a joint post with us.",
  },
  {
    name: "JayTee",
    handle: "jaytee.thecreator",
    url: "https://www.instagram.com/reel/Dfj6WpOsf08/",
    blurb: "Swapped soda for fresh juice on a fitness journey and gave us an honest review.",
  },
  {
    name: "Julie",
    handle: "julie_adaugo",
    url: "https://www.instagram.com/reel/DZaJVGVAwSm/",
    blurb: "Featured Mrs. Samuel fresh juice delivery in Lagos for her followers.",
  },
  {
    name: "Ekene",
    handle: "ekene.effects",
    url: "https://www.instagram.com/reel/DZFleV3ogSn/",
    blurb: "Showcased our range of 100% fresh juice flavours.",
  },
];

/**
 * News coverage of Mrs. Samuel, shown in the home page "In the news" strip.
 * Same rules as FEATURES: our own neutral summary, never a quote we did not
 * check word for word. No outlet logos (we don't own them): the name is text.
 * The strip only shows an item once its blog post (blogSlug) is published.
 */
export interface PressPhoto {
  src: string;
  alt: string;
  width: number;
  height: number;
}

export interface PressCoverage {
  outlet: string;
  /** The outlet's own headline, exactly as printed (used in Google data). */
  headline: string;
  /** Our own personalised title for the home page block. */
  title: string;
  /** ISO date (YYYY-MM-DD) the piece was published, when we know it. */
  date?: string;
  /** The outlet's article. */
  url: string;
  /** Slug of our blog post about the same news; the strip's main link. */
  blogSlug: string;
  /** Our one-line summary, in our own words. */
  summary: string;
  /** First photo is the main one; an optional second is a small inset. */
  photos: [PressPhoto, ...PressPhoto[]];
}

export const PRESS_COVERAGE: PressCoverage[] = [
  {
    outlet: "Vanguard",
    headline: "Fruit wastage: Firm targets farmers with new factory",
    title: "Mrs. Samuel opens new factory to cut fruit waste and back Nigerian farmers",
    date: "2026-12-08",
    url: "https://www.vanguardngr.com/2026/12/fruit-wastage-firm-targets-farmers-with-new-factory/",
    blogSlug: "new-factory-oke-afa-lagos",
    summary:
      "We opened our new juice factory in Oke-Afa, Lagos, to buy more fruit straight from Nigerian farmers and cut fruit waste.",
    photos: [
      {
        src: "/media/press/factory-ribbon.webp",
        alt: "Cutting the ribbon on the red door of the new Mrs. Samuel juice factory in Oke-Afa, Lagos",
        width: 1400,
        height: 933,
      },
      {
        src: "/media/press/factory-brand-wall.webp",
        alt: "The Mrs. Samuel Fruit Juice logo on a wall inside the new factory",
        width: 1400,
        height: 933,
      },
    ],
  },
  {
    outlet: "The Nation",
    headline: "Firm opens factory, targets wider market",
    title: "Mrs. Samuel opens factory to take natural juice beyond Lagos",
    date: "2026-12-08",
    url: "https://thenationonlineng.net/firm-opens-factory-targets-wider-market/",
    blogSlug: "onyinye-samuel-nothing-added-nothing-removed",
    summary:
      "Our new factory lets us press more fresh juice and grow beyond Lagos, while keeping our juice free of preservatives.",
    photos: [
      {
        src: "/media/press/launch-hall.webp",
        alt: "A full hall of guests at the Mrs. Samuel factory launch and press conference in Oke-Afa, Lagos",
        width: 1400,
        height: 933,
      },
    ],
  },
];

/** "8 December 2026" from "2026-12-08", without timezone drift. */
export function formatPressDate(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  if (!y || !m || !d) return iso;
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
}

/** The newest coverage whose blog post is published (its slug is in `slugs`), else null. */
export function latestPublishedCoverage(
  slugs: Iterable<string>,
  coverage: PressCoverage[] = PRESS_COVERAGE,
): PressCoverage | null {
  const published = new Set(slugs);
  return coverage.find((c) => published.has(c.blogSlug)) ?? null;
}

/** Every coverage item whose blog post is published, newest first (list order). */
export function publishedCoverage(
  slugs: Iterable<string>,
  coverage: PressCoverage[] = PRESS_COVERAGE,
): PressCoverage[] {
  const published = new Set(slugs);
  return coverage.filter((c) => published.has(c.blogSlug));
}

/** schema.org NewsArticle objects for coverage (for Organization.subjectOf and article citations). */
export function pressNewsArticlesLd(coverage: PressCoverage[] = PRESS_COVERAGE): object[] {
  return coverage.map((c) => ({
    "@type": "NewsArticle",
    headline: c.headline,
    url: c.url,
    ...(c.date ? { datePublished: c.date } : {}),
    publisher: { "@type": "Organization", name: c.outlet },
    about: { "@type": "Organization", name: "Mrs. Samuel Fruit Juice" },
  }));
}

/** Our blog posts about press coverage; each cites every outlet that covered the launch. */
export const PRESS_POST_SLUGS = [
  "new-factory-oke-afa-lagos",
  "onyinye-samuel-nothing-added-nothing-removed",
  "yetunde-agwuigbede-farmers-fruit-waste",
] as const;

/** Citation nodes for a blog post: the press coverage when it's one of our press posts, else []. */
export function pressCitationsFor(slug: string): object[] {
  return (PRESS_POST_SLUGS as readonly string[]).includes(slug) ? pressNewsArticlesLd() : [];
}
