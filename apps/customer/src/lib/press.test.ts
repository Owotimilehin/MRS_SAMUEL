import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  FEATURES,
  PRESS_COVERAGE,
  formatPressDate,
  latestPublishedCoverage,
  pressNewsArticlesLd,
  publishedCoverage,
} from "./press";

const PUBLIC = join(__dirname, "../../public");

describe("PRESS_COVERAGE", () => {
  it("has well-formed entries whose photos exist", () => {
    for (const c of PRESS_COVERAGE) {
      expect(c.url, c.outlet).toMatch(/^https:\/\//);
      expect(c.url, c.outlet).not.toMatch(/[?&](srtk|xtok|utm_[a-z]+)=/);
      if (c.date) expect(c.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(c.blogSlug).toMatch(/^[a-z0-9-]+$/);
      expect(c.summary).not.toMatch(/["“”]/); // our words, not a quote
      expect(c.title, c.outlet).toMatch(/^Mrs\. Samuel /); // personalised, not the generic "Firm…"
      for (const ph of c.photos) {
        expect(ph.alt.length, ph.src).toBeGreaterThan(10);
        expect(existsSync(join(PUBLIC, ph.src)), ph.src).toBe(true);
      }
    }
  });

  it("leaves FEATURES intact", () => {
    expect(FEATURES.length).toBeGreaterThan(0);
  });
});

describe("latestPublishedCoverage", () => {
  it("returns the coverage only once its blog post is published", () => {
    expect(latestPublishedCoverage([])).toBeNull();
    expect(latestPublishedCoverage(["some-other-post"])).toBeNull();
    expect(latestPublishedCoverage(["x", "new-factory-oke-afa-lagos"])?.outlet).toBe("Vanguard");
  });
});

describe("publishedCoverage", () => {
  it("lists every outlet whose blog post is published, Vanguard first", () => {
    expect(publishedCoverage([])).toEqual([]);
    expect(publishedCoverage(["new-factory-oke-afa-lagos"]).map((c) => c.outlet)).toEqual(["Vanguard"]);
    expect(
      publishedCoverage(["new-factory-oke-afa-lagos", "onyinye-samuel-nothing-added-nothing-removed"]).map((c) => c.outlet),
    ).toEqual(["Vanguard", "The Nation"]);
  });
});

describe("pressNewsArticlesLd", () => {
  it("names the outlet as publisher and links the article", () => {
    const [v, n] = pressNewsArticlesLd() as Record<string, unknown>[];
    expect(v).toMatchObject({ "@type": "NewsArticle", publisher: { name: "Vanguard" }, datePublished: "2026-12-08" });
    expect(n).toMatchObject({ publisher: { name: "The Nation" } });
    expect(n).toMatchObject({ datePublished: "2026-12-08" });
  });
});

describe("formatPressDate", () => {
  it("formats an ISO day without timezone drift", () => {
    expect(formatPressDate("2026-12-08")).toBe("8 December 2026");
  });

  it("returns bad input unchanged", () => {
    expect(formatPressDate("soon")).toBe("soon");
  });
});

describe("press in structured data", () => {
  it("the site-wide Organization lists every outlet that covered us", async () => {
    const { organizationLd } = await import("./seo");
    const org = organizationLd() as { subjectOf: { publisher: { name: string }; url: string }[] };
    expect(org.subjectOf.map((a) => a.publisher.name)).toEqual(["Vanguard", "The Nation"]);
  });

  it("press posts cite the coverage; other posts don't", async () => {
    const { pressCitationsFor } = await import("./press");
    expect(pressCitationsFor("onyinye-samuel-nothing-added-nothing-removed")).toHaveLength(2);
    expect(pressCitationsFor("juice-and-diabetes")).toEqual([]);
  });
});
