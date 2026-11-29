// Lagos first because it is the default and the only in-area state for live
// rider dispatch. The remaining 35 states + FCT are alphabetical.
export const NIGERIA_STATES = [
  "Lagos",
  "Abia",
  "Adamawa",
  "Akwa Ibom",
  "Anambra",
  "Bauchi",
  "Bayelsa",
  "Benue",
  "Borno",
  "Cross River",
  "Delta",
  "Ebonyi",
  "Edo",
  "Ekiti",
  "Enugu",
  "FCT (Abuja)",
  "Gombe",
  "Imo",
  "Jigawa",
  "Kaduna",
  "Kano",
  "Katsina",
  "Kebbi",
  "Kogi",
  "Kwara",
  "Nasarawa",
  "Niger",
  "Ogun",
  "Ondo",
  "Osun",
  "Oyo",
  "Plateau",
  "Rivers",
  "Sokoto",
  "Taraba",
  "Yobe",
  "Zamfara",
] as const;

export type NigeriaState = (typeof NIGERIA_STATES)[number];

/**
 * Turn whatever the state box holds into one of NIGERIA_STATES.
 *
 * Phone autofill can put a value the <select> has no option for (for example
 * "Lagos State"), which leaves the select blank. A blank state used to make
 * the API reject the order with "invalid request" (19 failed attempts in
 * Nov 2026). Blank or unrecognised falls back to Lagos, the shop's own state;
 * known spellings ("Lagos State", "abuja", "FCT") map to the list entry.
 */
export function normalizeState(raw: string | null | undefined): NigeriaState {
  const s = (raw ?? "").trim().toLowerCase().replace(/\s+state$/, "").replace(/\s+/g, " ");
  if (s === "") return "Lagos";
  if (s === "fct" || s === "abuja" || s.startsWith("fct") || s.includes("abuja")) return "FCT (Abuja)";
  const hit = NIGERIA_STATES.find((st) => st.toLowerCase() === s);
  return hit ?? "Lagos";
}
