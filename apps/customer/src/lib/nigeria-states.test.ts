import { describe, it, expect } from "vitest";
import { NIGERIA_STATES, normalizeState } from "./nigeria-states";

describe("NIGERIA_STATES", () => {
  it("lists 36 states plus FCT", () => {
    expect(NIGERIA_STATES).toHaveLength(37);
  });
  it("has Lagos first (the default)", () => {
    expect(NIGERIA_STATES[0]).toBe("Lagos");
  });
  it("includes FCT and is otherwise unique", () => {
    expect(NIGERIA_STATES).toContain("FCT (Abuja)");
    expect(new Set(NIGERIA_STATES).size).toBe(NIGERIA_STATES.length);
  });
});

describe("normalizeState", () => {
  it("falls back to Lagos for blank or missing", () => {
    expect(normalizeState("")).toBe("Lagos");
    expect(normalizeState("   ")).toBe("Lagos");
    expect(normalizeState(undefined)).toBe("Lagos");
    expect(normalizeState(null)).toBe("Lagos");
  });
  it("maps autofill spellings to the list", () => {
    expect(normalizeState("Lagos State")).toBe("Lagos");
    expect(normalizeState("lagos")).toBe("Lagos");
    expect(normalizeState("Cross River State")).toBe("Cross River");
    expect(normalizeState("akwa  ibom")).toBe("Akwa Ibom");
    expect(normalizeState("Abuja")).toBe("FCT (Abuja)");
    expect(normalizeState("FCT")).toBe("FCT (Abuja)");
  });
  it("keeps a valid choice unchanged", () => {
    expect(normalizeState("Rivers")).toBe("Rivers");
    expect(normalizeState("FCT (Abuja)")).toBe("FCT (Abuja)");
  });
  it("falls back to Lagos for an unknown value", () => {
    expect(normalizeState("Ontario")).toBe("Lagos");
  });
});
