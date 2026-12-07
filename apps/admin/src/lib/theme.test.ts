// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyTheme, nextTheme, readTheme, saveTheme } from "./theme.js";

/** A plain in-memory stand-in: the test runner's own storage is not always there. */
function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, String(v)),
    removeItem: (k) => void data.delete(k),
    clear: () => data.clear(),
    key: (i) => [...data.keys()][i] ?? null,
    get length() {
      return data.size;
    },
  };
}

describe("theme choice", () => {
  beforeEach(() => {
    vi.stubGlobal("localStorage", memoryStorage());
    document.documentElement.removeAttribute("data-theme");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("is dark when the device blocks storage", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("blocked");
      },
    });
    expect(readTheme()).toBe("dark");
  });

  it("is dark on a device that has never chosen", () => {
    expect(readTheme()).toBe("dark");
  });

  it("is dark when the saved value is not one we know", () => {
    window.localStorage.setItem("ms-theme", "purple");
    expect(readTheme()).toBe("dark");
  });

  it("remembers each choice, including 'same as this device'", () => {
    for (const choice of ["light", "system", "dark"] as const) {
      saveTheme(choice);
      expect(readTheme()).toBe(choice);
    }
  });

  it("marks the page for light and dark, and leaves it unmarked to follow the device", () => {
    applyTheme("dark");
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    applyTheme("light");
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
    applyTheme("system");
    expect(document.documentElement.hasAttribute("data-theme")).toBe(false);
  });

  it("the switch goes dark, light, same as this device, and back to dark", () => {
    expect(nextTheme("dark")).toBe("light");
    expect(nextTheme("light")).toBe("system");
    expect(nextTheme("system")).toBe("dark");
  });
});
