import { describe, it, expect } from "vitest";
import { clampOffset } from "./cart-bubble";

const VIEW = { width: 400, height: 800 };
const EDGE = 12;

describe("clampOffset", () => {
  it("leaves a bubble that is fully on screen where it is", () => {
    const offset = { x: -40, y: -100 };
    const box = { left: 280, top: 600, width: 64, height: 64 };
    expect(clampOffset(offset, box, VIEW, EDGE)).toEqual(offset);
  });

  it("pulls a bubble back from beyond the right and bottom edges", () => {
    // Saved on a wide screen, restored on a narrow one.
    const out = clampOffset(
      { x: 200, y: 50 },
      { left: 520, top: 770, width: 64, height: 64 },
      VIEW,
      EDGE,
    );
    // New left = 520 + (x - 200); right edge must sit at 400 - 12.
    expect(520 + (out.x - 200) + 64).toBe(VIEW.width - EDGE);
    expect(770 + (out.y - 50) + 64).toBe(VIEW.height - EDGE);
  });

  it("pulls a bubble back from beyond the left and top edges", () => {
    const out = clampOffset(
      { x: -900, y: -900 },
      { left: -580, top: -180, width: 64, height: 64 },
      VIEW,
      EDGE,
    );
    expect(-580 + (out.x - -900)).toBe(EDGE);
    expect(-180 + (out.y - -900)).toBe(EDGE);
  });

  it("keeps the top-left corner reachable on a screen smaller than the bubble", () => {
    const tiny = { width: 60, height: 60 };
    const out = clampOffset(
      { x: 0, y: 0 },
      { left: 30, top: 30, width: 64, height: 64 },
      tiny,
      EDGE,
    );
    expect(30 + out.x).toBe(EDGE);
    expect(30 + out.y).toBe(EDGE);
  });
});
