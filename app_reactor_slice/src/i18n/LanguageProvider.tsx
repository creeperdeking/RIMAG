import { Fragment, createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { formatNumber, type DisplayOptions } from "../../shared/numberDisplay";
import { formatPower, formatPowerMw, type PowerKind } from "../../shared/powerDisplay";
import { message, translator, type Language, type MessageKey } from "./catalog";
import { guessLanguage, isLanguage } from "./languagePreference";

const STORAGE_KEY = "rimag-language";

function selectedLanguage(): Language {
  try {
    const saved = window.localStorage.getItem(STORAGE_KEY);
    if (isLanguage(saved)) return saved;
  } catch {
    // Language detection still works when storage is disabled.
  }
  const { language, languages } = window.navigator;
  const { timeZone } = Intl.DateTimeFormat().resolvedOptions();
  return guessLanguage(timeZone, languages?.length ? languages : [language]);
}

function createTranslation(language: Language) {
  const locale = language === "fr" ? "fr-FR" : "en-US";
  return {
    language,
    locale,
    t: translator(language),
    rich(key: MessageKey, values: Readonly<Record<string, ReactNode>>) {
      return message(language, key).split(/\{(\w+)\}/g).map((part, index) =>
        index % 2 ? <Fragment key={index}>{values[part]}</Fragment> : part,
      );
    },
    formatNumber: (value: number | null | undefined, options?: DisplayOptions) =>
      formatNumber(value, { ...options, locale }),
    formatPower: (kw: number | null, kind: PowerKind) => formatPower(kw, kind, locale),
    formatPowerMw: (mw: number, kind: PowerKind) => formatPowerMw(mw, kind, locale),
  };
}

export type Translation = ReturnType<typeof createTranslation>;
const LanguageContext = createContext<Translation & { setLanguage: (language: Language) => void }>({
  ...createTranslation("en"),
  setLanguage: () => undefined,
});

export function LanguageProvider({ children }: { children: ReactNode }) {
  const [language, setLanguage] = useState(selectedLanguage);
  const translation = useMemo(() => createTranslation(language), [language]);
  const value = useMemo(() => ({ ...translation, setLanguage }), [translation]);

  useEffect(() => {
    document.documentElement.lang = language;
    document.title = translation.t("common.siteTitle");
    document.querySelector('meta[name="description"]')?.setAttribute("content", document.title);
    try {
      window.localStorage.setItem(STORAGE_KEY, language);
    } catch {
      // The switch still works when storage is disabled.
    }
  }, [language, translation]);

  return <LanguageContext.Provider value={value}>{children}</LanguageContext.Provider>;
}

export function useTranslation() {
  return useContext(LanguageContext);
}
