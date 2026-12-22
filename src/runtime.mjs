import { readFileSync } from "node:fs";
import {
  rulesetSeed,
  searchHts,
  calculateLandedCost,
  changelogEntries,
  assessRefundChannels,
} from "./index.mjs";

let cached = null;

export function loadFullRuntime() {
  if (cached) return cached;
  const raw = JSON.parse(readFileSync(new URL("./full-data.json", import.meta.url), "utf8"));
  const extraEntries = raw.mfnExtra.map(([hts8, description, general]) => ({
    hts8,
    description,
    general,
  }));
  const fullRuleset = {
    ...rulesetSeed,
    mfn: [...rulesetSeed.mfn, ...extraEntries],
  };
  cached = {
    fullRuleset,
    china301Table: raw.china301Full,
  };
  return cached;
}

export function prettyHts(code) {
  const d = String(code || "").replace(/\D/g, "").slice(0, 8);
  return d.length === 8 ? `${d.slice(0, 4)}.${d.slice(4, 6)}.${d.slice(6)}` : String(code || "");
}

export function buildActionLinks({ hts, value, origin = "CN", units = 1, freight = 0, mode = "sea", locale = "en" }) {
  const loc = locale === "zh" ? "zh" : "en";
  const base = "https://invoicetariff.com";
  const pretty = prettyHts(hts);
  const digits = String(hts || "").replace(/\D/g, "").slice(0, 8);
  const qp = new URLSearchParams({
    v: String(value),
    hts: pretty,
    origin: String(origin).toUpperCase(),
    units: String(units),
    freight: String(freight ?? 0),
    mode: String(mode),
  });
  return {
    invoicePdfUrl: `${base}/${loc}/invoice?${qp.toString()}`,
    calculatorUrl: `${base}/${loc}/tariff-calculator?${qp.toString()}`,
    watchHtsAlertsUrl: digits.length === 8 ? `${base}/${loc}/hts/${digits}` : `${base}/${loc}/radar`,
    audit7501LocalUrl: `${base}/${loc}/ieepa-refund`,
  };
}

export {
  rulesetSeed,
  searchHts,
  calculateLandedCost,
  changelogEntries,
  assessRefundChannels,
};
