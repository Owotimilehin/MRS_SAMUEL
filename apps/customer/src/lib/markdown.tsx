// apps/customer/src/lib/markdown.tsx
import type { ReactNode } from "react";
import { IMG_SIZE } from "@/lib/media";
import { safeHref, safeImageUrl } from "@/lib/safe-url";

/**
 * Render a markdown string covering the blocks our blog content uses:
 * headings (#, ##, ###), > blockquotes, unordered (- ) and ordered (1. ) lists,
 * images on their own line (![alt](url "caption")), and paragraphs (separated
 * by blank lines). Two or more image lines in one block make a photo gallery.
 * Inline: **bold** and [text](url).
 * Intentionally lightweight — not a full CommonMark parser, no new dependency.
 */
export function renderMarkdown(md: string): ReactNode[] {
  const blocks = md
    .replace(/\r\n/g, "\n")
    .split(/\n{2,}/)
    .map((b) => b.replace(/\s+$/, ""))
    .filter((b) => b.trim());
  return blocks.map((block, i) => renderBlock(block, i));
}

/** One whole line that is just an image: ![alt](url) or ![alt](url "caption"). */
const IMAGE_LINE = /^!\[([^\]]*)\]\(\s*([^\s)]+)(?:\s+"([^"]*)")?\s*\)$/;

interface MdImage {
  alt: string;
  src: string | null;
  caption: string;
}

function parseImageLine(line: string): MdImage | null {
  const m = IMAGE_LINE.exec(line.trim());
  if (!m) return null;
  return { alt: m[1]!.trim(), src: safeImageUrl(m[2]), caption: (m[3] ?? "").trim() };
}

function renderFigure(img: MdImage, inGallery: boolean): ReactNode {
  if (!img.src) return null;
  return (
    <figure className="m-0">
      {/* Natural aspect ratio (no cropping): landscape and portrait photos both
          show whole. width/height reserve a 3:2 box until the file loads. */}
      <img
        src={img.src}
        alt={img.alt || img.caption}
        width={IMG_SIZE.photo.width}
        height={IMG_SIZE.photo.height}
        loading="lazy"
        decoding="async"
        className={
          inGallery
            ? "block h-auto w-full rounded-2xl bg-[color:var(--cream)] object-cover"
            : "mx-auto block h-auto max-h-[80vh] w-auto max-w-full rounded-[1.5rem] bg-[color:var(--cream)] object-cover"
        }
      />
      {img.caption && (
        <figcaption className="mt-2.5 text-center text-sm leading-snug text-[color:var(--brand)]/60">
          {img.caption}
        </figcaption>
      )}
    </figure>
  );
}

function renderImages(imgs: MdImage[], key: number): ReactNode {
  const shown = imgs.filter((img) => img.src);
  if (shown.length === 0) return null;
  if (shown.length === 1) {
    return (
      <div key={key} className="my-10">
        {renderFigure(shown[0]!, false)}
      </div>
    );
  }
  const odd = shown.length % 2 === 1;
  return (
    <div key={key} className="my-10 grid grid-cols-1 items-start gap-4 sm:grid-cols-2 sm:gap-5">
      {shown.map((img, j) => (
        // With an odd count the last photo spans both columns, so the grid has no hole.
        <div key={j} className={odd && j === shown.length - 1 ? "sm:col-span-2" : undefined}>
          {renderFigure(img, true)}
        </div>
      ))}
    </div>
  );
}

function renderBlock(block: string, key: number): ReactNode {
  const trimmed = block.trim();
  const lines = trimmed.split("\n");

  // Images — a block of only image lines is one figure (1) or a gallery (2+).
  const images = lines.map(parseImageLine);
  if (images.every((img) => img !== null)) return renderImages(images as MdImage[], key);
  // A block mixing image lines with text: split it into runs and render each.
  if (images.some((img) => img !== null)) {
    const runs: string[][] = [];
    lines.forEach((l, j) => {
      const isImg = images[j] !== null;
      const prev = runs[runs.length - 1];
      if (prev && (parseImageLine(prev[0]!) !== null) === isImg) prev.push(l);
      else runs.push([l]);
    });
    return (
      <div key={key} className="space-y-6">
        {runs.map((r, j) => renderBlock(r.join("\n"), j))}
      </div>
    );
  }

  // Headings — all rendered with the same section-heading styling.
  const heading = /^(#{1,3})\s+(.*)$/.exec(trimmed);
  if (heading) {
    return (
      <h2 key={key} className="font-display text-2xl sm:text-3xl text-[color:var(--brand)] mt-10">
        {renderInline(heading[2]!)}
      </h2>
    );
  }

  // Blockquote — one or more lines each starting with "> ".
  if (trimmed.startsWith("> ")) {
    const text = trimmed
      .split("\n")
      .map((l) => l.replace(/^>\s?/, ""))
      .join(" ");
    return (
      <blockquote
        key={key}
        className="my-8 border-l-4 border-[color:var(--brand-orange)] pl-5 font-display text-xl sm:text-2xl text-[color:var(--brand)] italic"
      >
        "{renderInline(text)}"
      </blockquote>
    );
  }

  // Lists — every line starts with "- " (unordered) or "N. " (ordered).
  const isUnordered = lines.every((l) => /^[-*]\s+/.test(l));
  const isOrdered = lines.every((l) => /^\d+\.\s+/.test(l));
  if (isUnordered || isOrdered) {
    const items = lines.map((l, j) => (
      <li key={j} className="leading-[1.6]">
        {renderInline(l.replace(/^([-*]|\d+\.)\s+/, ""))}
      </li>
    ));
    return isOrdered ? (
      <ol key={key} className="list-decimal pl-6 space-y-2">
        {items}
      </ol>
    ) : (
      <ul key={key} className="list-disc pl-6 space-y-2">
        {items}
      </ul>
    );
  }

  return <p key={key}>{renderInline(trimmed)}</p>;
}

/**
 * Parse a single line for **bold** and [text](url); returns React nodes.
 * An image written mid-sentence (![alt](url)) is dropped: images are block-level.
 * A link whose URL is not allow-listed (see safeHref) renders as plain text.
 */
function renderInline(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  // Matches an inline image (dropped), **bold** or [label](href). Left-to-right.
  const re = /!\[[^\]]*\]\([^)]*\)|\*\*([^*]+)\*\*|\[([^\]]+)\]\(([^)]+)\)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let k = 0;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) nodes.push(text.slice(last, m.index));
    if (m[1] !== undefined) {
      nodes.push(
        <strong key={k++} className="font-semibold text-[color:var(--brand)]">
          {m[1]}
        </strong>,
      );
    } else if (m[2] !== undefined && m[3] !== undefined) {
      const href = safeHref(m[3]);
      if (!href) {
        nodes.push(m[2]);
      } else {
        const external = /^https?:\/\//i.test(href);
        nodes.push(
          <a
            key={k++}
            href={href}
            {...(external ? { target: "_blank", rel: "noreferrer" } : {})}
            className="font-semibold text-[color:var(--brand-orange)] underline underline-offset-2"
          >
            {m[2]}
          </a>,
        );
      }
    }
    last = re.lastIndex;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}
