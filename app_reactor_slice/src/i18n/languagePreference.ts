import type { Language } from "./catalog";

// Zones specific to France, Monaco, and the French overseas territories.
// Shared zones such as America/Toronto fall back to the browser's preferences.
const FRENCH_TIME_ZONES = new Set([
  "Europe/Paris",
  "Europe/Monaco",
  "America/Cayenne",
  "America/Guadeloupe",
  "America/Marigot",
  "America/Martinique",
  "America/Miquelon",
  "America/St_Barthelemy",
  "Indian/Mayotte",
  "Indian/Reunion",
  "Pacific/Gambier",
  "Pacific/Marquesas",
  "Pacific/Noumea",
  "Pacific/Tahiti",
  "Pacific/Wallis",
]);

export function isLanguage(value: string | null): value is Language {
  return value === "en" || value === "fr";
}

export function guessLanguage(timeZone: string | undefined, locales: readonly string[]): Language {
  if (timeZone && FRENCH_TIME_ZONES.has(timeZone)) return "fr";
  for (const locale of locales) {
    const language = locale.split("-")[0].toLowerCase();
    if (isLanguage(language)) return language;
  }
  return "en";
}
