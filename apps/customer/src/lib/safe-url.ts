// apps/customer/src/lib/safe-url.ts
//
// Allow-lists for URLs that come from content (blog posts, cover photos) and
// end up in an `<img src>` or `<a href>`. Anything not on the list is dropped.

/**
 * An image URL we will put in an `<img src>`: a site path ("/media/…", but
 * not protocol-relative "//…") or an https URL. Anything else returns null.
 */
export function safeImageUrl(url: string | null | undefined): string | null {
  const u = url?.trim();
  if (!u) return null;
  if (u.startsWith("/") && !u.startsWith("//")) return u;
  if (/^https:\/\//i.test(u)) return u;
  return null;
}

/**
 * A link target we will put in an `<a href>`: a site path, an in-page anchor,
 * http(s), mailto: or tel:. Anything else (javascript:, data:, //host) is null.
 */
export function safeHref(url: string | null | undefined): string | null {
  const u = url?.trim();
  if (!u) return null;
  if (u.startsWith("/") && !u.startsWith("//")) return u;
  if (/^(#|https?:\/\/|mailto:|tel:)/i.test(u)) return u;
  return null;
}
