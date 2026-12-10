import { createElement, Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { renderMarkdown } from "./markdown";
import { safeHref, safeImageUrl } from "./safe-url";

const html = (md: string) =>
  renderToStaticMarkup(createElement(Fragment, null, ...renderMarkdown(md)));

describe("renderMarkdown images", () => {
  it("renders a lone image line as a figure with caption", () => {
    const out = html(
      '![Ribbon cutting](/media/press/factory-ribbon.webp "Opening day in Oke-Afa")',
    );
    expect(out).toContain("<figure");
    expect(out).toContain('src="/media/press/factory-ribbon.webp"');
    expect(out).toContain('alt="Ribbon cutting"');
    expect(out).toContain('loading="lazy"');
    expect(out).toContain('decoding="async"');
    expect(out).toContain("<figcaption");
    expect(out).toContain("Opening day in Oke-Afa");
    expect(out).not.toContain("<p>");
  });

  it("renders without a caption, falling back alt to caption when alt is empty", () => {
    expect(html("![A](https://cdn.example.com/a.webp)")).not.toContain("<figcaption");
    expect(html('![](/a.webp "Cap")')).toContain('alt="Cap"');
  });

  it("makes a gallery from a block of 2+ image lines", () => {
    const out = html('![One](/a.webp "First")\n![Two](/b.webp)\n![Three](/c.webp)');
    expect(out).toContain("sm:grid-cols-2");
    expect(out.match(/<figure/g)).toHaveLength(3);
    expect(out).toContain("sm:col-span-2"); // odd count: last spans both columns
  });

  it("drops images with disallowed URLs", () => {
    for (const bad of [
      "javascript:alert(1)",
      "//evil.example.com/x.png",
      "http://x/a.png",
      "data:image/png;base64,AA",
      "relative.png",
    ]) {
      const out = html(`![x](${bad})`);
      expect(out, bad).not.toContain("<img");
      expect(out, bad).not.toContain(bad);
    }
  });

  it("splits a block that mixes text and image lines", () => {
    const out = html("Intro line.\n![Hall](/hall.webp)\nAfter line.");
    expect(out).toContain("<p>Intro line.</p>");
    expect(out).toContain('src="/hall.webp"');
    expect(out).toContain("<p>After line.</p>");
  });

  it("does not turn an inline image into a link", () => {
    const out = html("See ![pic](/a.webp) here and [this](/blog).");
    expect(out).not.toContain('href="/a.webp"');
    expect(out).not.toContain("<img");
    expect(out).toContain('href="/blog"');
  });
});

describe("renderMarkdown links", () => {
  it("keeps allowed hrefs; external ones open in a new tab", () => {
    expect(html("[a](/juices)")).toContain('href="/juices"');
    expect(html("[a](#faq)")).toContain('href="#faq"');
    expect(html("[a](mailto:hi@example.com)")).toContain('href="mailto:hi@example.com"');
    expect(html("[a](tel:+2348000000000)")).toContain('href="tel:+2348000000000"');
    const ext = html("[Vanguard](https://www.vanguardngr.com/x)");
    expect(ext).toContain('target="_blank"');
    expect(html("[a](http://example.com)")).toContain('href="http://example.com"');
  });

  it("renders disallowed hrefs as plain text", () => {
    for (const bad of [
      "javascript:void0",
      "data:text/html,x",
      "//evil.example.com",
      "vbscript:x",
    ]) {
      const out = html(`Click [here](${bad}) now.`);
      expect(out, bad).not.toContain("<a");
      expect(out, bad).toContain("Click here now.");
    }
    // A URL can't contain ")" in this lightweight parser; still never a link.
    expect(html("[x](javascript:alert(1))")).not.toContain("<a");
  });

  it("still renders bold, headings, lists and quotes", () => {
    const out = html("## Title\n\n**Bold** text\n\n- one\n- two\n\n> quote");
    expect(out).toContain("<h2");
    expect(out).toContain("<strong");
    expect(out).toContain("<ul");
    expect(out).toContain("<blockquote");
  });
});

describe("safe-url", () => {
  it("safeImageUrl allows site paths and https only", () => {
    expect(safeImageUrl("/media/a.webp")).toBe("/media/a.webp");
    expect(safeImageUrl("https://x/a.webp")).toBe("https://x/a.webp");
    expect(safeImageUrl("//x/a.webp")).toBeNull();
    expect(safeImageUrl("http://x/a.webp")).toBeNull();
    expect(safeImageUrl(null)).toBeNull();
  });

  it("safeHref allows /, #, http(s), mailto and tel", () => {
    expect(safeHref("JavaScript:alert(1)")).toBeNull();
    expect(safeHref("/x")).toBe("/x");
    expect(safeHref("HTTPS://x")).toBe("HTTPS://x");
  });
});
