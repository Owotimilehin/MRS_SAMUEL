/** Where the floating cart bubble currently sits on screen. */
export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * Keep the cart bubble on screen. Given its current drag offset and where that
 * offset puts it, return the offset that brings it back inside the viewport
 * with `edge` pixels to spare. An offset that is already fine comes back
 * unchanged. Used after restoring a saved position and when the window is
 * resized or the phone is rotated.
 */
export function clampOffset(
  offset: { x: number; y: number },
  box: Box,
  viewport: { width: number; height: number },
  edge: number,
): { x: number; y: number } {
  let { x, y } = offset;
  const right = box.left + box.width;
  const bottom = box.top + box.height;
  // Right/bottom first, then left/top, so on a screen too small to hold the
  // bubble plus both gaps the top-left corner wins and it stays reachable.
  if (right > viewport.width - edge) x -= right - (viewport.width - edge);
  if (bottom > viewport.height - edge) y -= bottom - (viewport.height - edge);
  const left = box.left + (x - offset.x);
  const top = box.top + (y - offset.y);
  if (left < edge) x += edge - left;
  if (top < edge) y += edge - top;
  return { x, y };
}
