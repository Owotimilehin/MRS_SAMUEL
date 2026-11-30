import { describe, expect, it } from "vitest";
import { isOutsideLagos } from "./delivery-area.js";

describe("isOutsideLagos", () => {
  it("treats missing, blank and Lagos spellings as in Lagos", () => {
    for (const s of [null, undefined, "", "  ", "Lagos", " lagos ", "Lagos State", "LAGOS STATE"]) {
      expect(isOutsideLagos(s)).toBe(false);
    }
  });
  it("treats other states as outside Lagos", () => {
    for (const s of ["Ogun", "Cross River", "FCT (Abuja)", "Rivers State"]) {
      expect(isOutsideLagos(s)).toBe(true);
    }
  });
});
