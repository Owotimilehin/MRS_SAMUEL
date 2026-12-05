import { describe, it, expect } from "vitest";
import { factoryNote, FACTORY_NOTE } from "./factory-note.js";

const base = { channel: "online", isPreorder: true, producedAt: null, status: "paid" };

describe("factoryNote", () => {
  it("shows on an open factory-backed online order", () => {
    expect(factoryNote(base)).toBe(FACTORY_NOTE);
    expect(factoryNote({ ...base, status: "confirmed" })).toBe(FACTORY_NOTE);
    expect(FACTORY_NOTE).toBe("Shop is short. Bring bottles from the factory before fulfilling.");
  });

  it("hides once produced, closed, or for orders the shop covered", () => {
    expect(factoryNote({ ...base, producedAt: "2026-12-05T10:00:00Z" })).toBeNull();
    expect(factoryNote({ ...base, status: "cancelled" })).toBeNull();
    expect(factoryNote({ ...base, status: "delivered" })).toBeNull();
    expect(factoryNote({ ...base, isPreorder: false })).toBeNull();
  });

  it("is only for website orders (the till's own pre-orders are made to order)", () => {
    expect(factoryNote({ ...base, channel: "walkup" })).toBeNull();
  });
});
