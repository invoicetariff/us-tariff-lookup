#!/usr/bin/env node
// us-tariff CLI — zero-dependency command line over the bundled engine (dist/index.mjs).
// All commands print JSON to stdout with rulesetVersion / dataAsOf / disclaimer attached.
import {
  rulesetSeed,
  searchHts,
  calculateLandedCost,
  changelogEntries,
  assessRefundChannels,
} from "./index.mjs";

const [, , cmd, ...rest] = process.argv;

function arg(flag) {
  const i = rest.indexOf(flag);
  return i >= 0 ? rest[i + 1] : undefined;
}
function has(flag) {
  return rest.includes(flag);
}

const ENVELOPE = () => ({
  rulesetVersion: rulesetSeed.version,
  dataAsOf: rulesetSeed.asOf,
  disclaimer:
    "Estimates for planning only — not legal advice. Many v0.3.x rate lines carry sample/unverified flags; your customs broker signs the entry, not this tool.",
});

const USAGE = `us-tariff — US import tariff engine (ruleset v${rulesetSeed.version}, as of ${rulesetSeed.asOf})

Usage:
  us-tariff meta
      Version, coverage, and links.

  us-tariff search <query> [--limit N]
      HTS code lookup by code prefix, English description, or Chinese keyword.

  us-tariff calc --hts <code> --value <USD> --origin <CC> [--dest <CC>] --mode <sea|air|express|postal>
                 [--entry-date YYYY-MM-DD] [--units N] [--weight <kg>] [--freight <USD>]
                 [--margin 0.3] [--manual] [--locale en|zh]
      Stacked duties (MFN + Section 301 China/global + 232/338 + IEEPA) + MPF/HMF fees
      + landed cost. entry-date defaults to today (must be within asOf + 90 days).

  us-tariff refund --entry-date YYYY-MM-DD [--liquidated --liquidation-date YYYY-MM-DD]
      Which refund channel applies (IEEPA/CAPE/protest/drawback) and its deadlines.

  us-tariff changelog [--limit N]
      Recent published rule changes (published + upcoming).
`;

function fail(msg) {
  process.stderr.write(`error: ${msg}\n\n${USAGE}`);
  process.exit(1);
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

try {
  switch (cmd) {
    case undefined:
    case "-h":
    case "--help":
    case "help": {
      process.stdout.write(USAGE);
      break;
    }

    case "meta": {
      process.stdout.write(
        JSON.stringify(
          {
            ...ENVELOPE(),
            name: "us-tariff-lookup",
            coverage: {
              mfnCuratedCodes: rulesetSeed.mfn.length,
              china301Lines: rulesetSeed.china301.length,
              global301Tiers: rulesetSeed.global301.tiers.length,
              section232Measures: rulesetSeed.section232.length,
              changelogEntries: changelogEntries.length,
            },
            homepage: "https://invoicetariff.com",
            data: {
              ruleset: "https://github.com/invoicetariff/us-tariff-rates-2026",
              fullHtsTable: "https://github.com/invoicetariff/hs-codes-database",
            },
          },
          null,
          2,
        ) + "\n",
      );
      break;
    }

    case "search": {
      const query = rest.find((r) => !r.startsWith("--"));
      if (!query) fail("search needs a query, e.g. us-tariff search \"cotton t-shirt\"");
      const limit = Number(arg("--limit") ?? 20);
      const hits = searchHts(rulesetSeed, query, limit).map((h) => ({
        hts8: h.entry.hts8,
        description: h.entry.description,
        mfnGeneral: h.entry.general,
        matchedBy: h.matchedBy,
        sampleData: h.entry.sample ?? false,
      }));
      process.stdout.write(JSON.stringify({ ...ENVELOPE(), query, count: hits.length, hits }, null, 2) + "\n");
      break;
    }

    case "calc": {
      const hts = arg("--hts");
      const value = Number(arg("--value"));
      const origin = arg("--origin") ?? "CN";
      const mode = arg("--mode") ?? "sea";
      const MODES = ["sea", "air", "express", "postal"];
      if (!hts) fail("calc needs --hts <code>");
      if (!Number.isFinite(value) || value <= 0) fail("calc needs --value <USD> greater than 0");
      if (!MODES.includes(mode)) fail(`--mode must be one of: ${MODES.join(" | ")} (got "${mode}")`);
      const result = calculateLandedCost(rulesetSeed, {
        hts,
        value,
        originCountry: origin,
        destCountry: arg("--dest"),
        entryDate: arg("--entry-date") ?? today(),
        mode,
        units: Number(arg("--units") ?? 1),
        weightKg: arg("--weight") ? Number(arg("--weight")) : undefined,
        freight: arg("--freight") ? Number(arg("--freight")) : undefined,
        targetMargin: arg("--margin") ? Number(arg("--margin")) : undefined,
        manualEntry: has("--manual") || undefined,
        locale: arg("--locale") ?? "en",
      });
      process.stdout.write(JSON.stringify({ ...ENVELOPE(), result }, null, 2) + "\n");
      break;
    }

    case "refund": {
      const entryDate = arg("--entry-date");
      if (!entryDate) fail("refund needs --entry-date YYYY-MM-DD");
      const liquidated = has("--liquidated");
      const liquidationDate = arg("--liquidation-date");
      if (liquidated && !liquidationDate) fail("--liquidated requires --liquidation-date YYYY-MM-DD");
      const result = assessRefundChannels(
        {
          entryDate,
          liquidated: liquidated || undefined,
          liquidationDate: liquidated ? liquidationDate : undefined,
        },
        arg("--as-of") ?? today(),
      );
      process.stdout.write(JSON.stringify({ ...ENVELOPE(), result }, null, 2) + "\n");
      break;
    }

    case "changelog": {
      const limit = Number(arg("--limit") ?? 10);
      const entries = changelogEntries.slice(0, limit).map((e) => ({
        id: e.id,
        date: e.date,
        layer: e.layer,
        status: e.status,
        title: e.titleEn || e.title,
      }));
      process.stdout.write(JSON.stringify({ ...ENVELOPE(), count: entries.length, entries }, null, 2) + "\n");
      break;
    }

    default:
      fail(`unknown command "${cmd}"`);
  }
} catch (err) {
  const code = err?.code ? ` [${err.code}]` : "";
  process.stderr.write(`error${code}: ${err?.message ?? err}\n`);
  process.exit(1);
}
