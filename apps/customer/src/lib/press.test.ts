import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FEATURES, PRESS_COVERAGE, formatPressDate, latestPublishedCoverage } from "./press";

const PUBLIC = join(__dirname, "../../public");

describe("PRESS_COVERAGE", () => {
  it("has well-formed entries whose photos exist", () => {
    for (const c of PRESS_COVERAGE) {
      expect(c.url, c.outlet).toMatch(/^https:\/\//);
      expect(c.url, c.outlet).not.toMatch(/[?&](srtk|xtok|utm_[a-z]+)=/);
      expect(c.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(c.blogSlug).toMatch(/^[a-z0-9-]+$/);
      expect(c.summary).not.toMatch(/["“”]/); // our words, not a quote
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

describe("formatPressDate", () => {
  it("formats an ISO day without timezone drift", () => {
    expect(formatPressDate("2026-12-08")).toBe("8 December 2026");
  });

  it("returns bad input unchanged", () => {
    expect(formatPressDate("soon")).toBe("soon");
  });
});
