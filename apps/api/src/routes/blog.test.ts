import { describe, expect, it } from "vitest";
import { CoverUrl } from "./blog.js";

describe("CoverUrl", () => {
  it("accepts absolute http(s) URLs", () => {
    expect(CoverUrl.safeParse("https://cdn.example.com/a.webp").success).toBe(true);
    expect(CoverUrl.safeParse("http://example.com/a.jpg").success).toBe(true);
  });

  it("accepts site-relative /media/ paths", () => {
    expect(CoverUrl.safeParse("/media/press/factory-ribbon.webp").success).toBe(true);
  });

  it("rejects other relative paths and schemes", () => {
    for (const bad of [
      "/etc/passwd",
      "media/press/x.webp",
      "//evil.example.com/x.webp",
      "/media/",
      "/media/a b.webp",
      "javascript:alert(1)",
      "data:image/png;base64,AAAA",
      "",
    ]) {
      expect(CoverUrl.safeParse(bad).success, bad).toBe(false);
    }
  });

  it("still allows null when made nullable", () => {
    expect(CoverUrl.nullable().safeParse(null).success).toBe(true);
  });
});
