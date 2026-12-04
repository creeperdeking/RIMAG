import assert from "node:assert/strict";
import { test } from "node:test";
import { formatNumber } from "../../shared/numberDisplay";
import { translator } from "./catalog";
import { guessLanguage } from "./languagePreference";
import { materialId, materialLabel } from "./materialLabels";
import { messages } from "./messages";

test("English and French messages have matching named fields", () => {
  const fields = (text: string) => [...new Set(Array.from(text.matchAll(/\{(\w+)\}/g)).map((match) => match[1]))].sort();
  for (const [key, [english, french]] of Object.entries(messages)) {
    assert.ok(english.trim() && french.trim(), key);
    assert.deepEqual(fields(french), fields(english), key);
  }
});

test("language selection changes displayed numbers and leaves material IDs portable", () => {
  const french = translator("fr");
  assert.equal(french("simulation.elapsed", { start: "09:00", duration: "12m" }), "Démarré le 09:00 · Durée totale 12m");
  assert.equal(translator("en")("common.save"), "Save");
  assert.equal(french("common.save"), "Enregistrer");
  assert.equal(formatNumber(135.4, { locale: "fr-FR" }), "135");
  assert.equal(formatNumber(12.34, { locale: "fr-FR" }), "12,3");
  assert.equal(formatNumber(0.044, { locale: "fr-FR" }), "0,04");
  assert.equal(materialLabel("Light Water 3", french), "Eau légère 3");
  assert.equal(materialId("Eau légère 3", french), "Light Water 3");
  assert.equal(materialId("Matériau personnalisé", french), "Matériau personnalisé");
});

test("first visits use a French location hint or the browser's first supported language", () => {
  assert.equal(guessLanguage("Europe/Paris", ["en-US"]), "fr");
  assert.equal(guessLanguage("America/Cayenne", ["en-US"]), "fr");
  assert.equal(guessLanguage("America/Toronto", ["en-CA", "fr-CA"]), "en");
  assert.equal(guessLanguage("America/Toronto", ["fr-CA", "en-CA"]), "fr");
  assert.equal(guessLanguage("UTC", ["de-DE", "FR-FR", "en"]), "fr");
  assert.equal(guessLanguage(undefined, ["de-DE"]), "en");
});
