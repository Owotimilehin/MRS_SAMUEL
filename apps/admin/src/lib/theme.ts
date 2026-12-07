/**
 * Light / dark choice for the shop admin + till. Dark is the default: a device
 * that has never chosen gets dark. "system" follows the device, and is a choice
 * someone makes with the header switch.
 * The choice is a per-device convenience, so it lives in localStorage; when
 * storage is blocked the app simply shows the default.
 */
export type ThemeChoice = "system" | "light" | "dark";

export const DEFAULT_THEME: ThemeChoice = "dark";

const KEY = "ms-theme";

export function readTheme(): ThemeChoice {
  try {
    const v = window.localStorage.getItem(KEY);
    return v === "light" || v === "dark" || v === "system" ? v : DEFAULT_THEME;
  } catch {
    return DEFAULT_THEME;
  }
}

export function applyTheme(choice: ThemeChoice): void {
  const root = document.documentElement;
  if (choice === "system") root.removeAttribute("data-theme");
  else root.setAttribute("data-theme", choice);
}

export function saveTheme(choice: ThemeChoice): void {
  try {
    window.localStorage.setItem(KEY, choice);
  } catch {
    /* storage blocked: the choice still applies for this visit */
  }
  applyTheme(choice);
}

/** dark → light → system → dark */
export function nextTheme(choice: ThemeChoice): ThemeChoice {
  return choice === "dark" ? "light" : choice === "light" ? "system" : "dark";
}
