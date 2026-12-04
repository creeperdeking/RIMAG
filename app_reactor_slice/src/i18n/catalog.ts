import { messages } from "./messages";

export type Language = "en" | "fr";
export type MessageKey = keyof typeof messages;
export type MessageValues = Readonly<Record<string, string | number | boolean | null | undefined>>;
export type Translate = (key: MessageKey, values?: MessageValues) => string;

export function message(language: Language, key: MessageKey): string {
  return messages[key][language === "en" ? 0 : 1];
}

/** Replaces named fields so each language can put measurements in its own order. */
export function translator(language: Language): Translate {
  return (key, values) => message(language, key).replace(/\{(\w+)\}/g, (_, field: string) => {
    const value = values?.[field];
    return typeof value === "number" || typeof value === "string" ? String(value) : "";
  });
}
