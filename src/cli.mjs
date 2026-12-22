#!/usr/bin/env node
// us-tariff CLI & MCP launcher — zero-dependency CLI over full 13,000+ MFN & 10,942 China 301 engine.
import {
  loadFullRuntime,
  buildActionLinks,
  prettyHts,
  searchHts,
  calculateLandedCost,
  changelogEntries,
  assessRefundChannels,
  rulesetSeed,
} from "./runtime.mjs";
import { startMcpServer } from "./mcp.mjs";

const [, , cmd, ...rest] = process.argv;

if (cmd === "mcp") {
  startMcpServer();
} else {
  runCli();
}

function arg(flag) {
  const i = rest.indexOf(flag);
  return i >= 0 ? rest[i + 1] : undefined;
}
function has(flag) {
  return rest.includes(flag);
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

function runCli() {
  const { fullRuleset, china301Table } = loadFullRuntime();
  const ENVELOPE = () => ({
    rulesetVersion: fullRuleset.version,
    dataAsOf: fullRuleset.asOf,
    disclaimer:
      "Estimates for planning only — not legal advice; your licensed customs broker signs the CBP entry.",
  });

  const USAGE = `us-tariff v0.2.0 — US import tariff engine & MCP Server (ruleset v${fullRuleset.version}, as of ${fullRuleset.asOf})

Usage:
  us-tariff mcp
      Start Model Context Protocol (MCP) server over stdio (for Claude, Cursor, Codex, OpenClaw, etc.).

  us-tariff meta
      Version, full table coverage, and links.

  us-tariff search <query> [--limit N]
      Search ${fullRuleset.mfn.length.toLocaleString()} USITC 8-digit HTS codes by code prefix, English description, or Chinese keyword.

  us-tariff calc --hts <code> --value <USD> --origin <CC> [--dest <CC>] --mode <sea|air|express|postal>
                 [--entry-date YYYY-MM-DD] [--units N] [--weight <kg>] [--freight <USD>]
                 [--margin 0.3] [--manual] [--locale en|zh]
      Stacked duties (MFN + full 10,942-code China 301 & exclusions + Global 301 + 232/338 + IEEPA)
      + MPF/HMF fees + landed cost + pre-filled Commercial Invoice PDF link.

  us-tariff refund --entry-date YYYY-MM-DD [--liquidated --liquidation-date YYYY-MM-DD] [--locale en|zh]
      Evaluate refund channels (CAPE 80d / CBP Protest 180d / Drawback) + local Form 7501 audit link.

  us-tariff changelog [--limit N]
      Recent curated Federal Register US tariff & fee changes.
`;

  function fail(msg) {
    process.stderr.write(`error: ${msg}\n\n${USAGE}`);
    process.exit(1);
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
              version: "0.2.0",
              coverage: {
                mfnTotalCodes: fullRuleset.mfn.length,
                mfnBilingualRichCodes: rulesetSeed.mfn.length,
                china301FullCodes: Object.keys(china301Table.codes).length,
                china301ActiveExclusions: china301Table.exclusions.count,
                global301Tiers: fullRuleset.global301.tiers.length,
                section232Measures: fullRuleset.section232.length,
                changelogEntries: changelogEntries.length,
              },
              homepage: "https://invoicetariff.com",
              invoiceGenerator: "https://invoicetariff.com/en/invoice",
              local7501Scanner: "https://invoicetariff.com/en/ieepa-refund",
            },
            null,
            2,
          ) + "\n",
        );
        break;
      }

      case "search": {
        const query = rest.find((r) => !r.startsWith("--"));
        if (!query) fail('search needs a query, e.g. us-tariff search "power supply"');
        const limit = Number(arg("--limit") ?? 20);
        const hits = searchHts(fullRuleset, query, limit).map((h) => ({
          hts8: h.entry.hts8,
          htsFormatted: prettyHts(h.entry.hts8),
          description: h.entry.description,
          descriptionZh: h.entry.descriptionZh,
          mfnGeneral: h.entry.general,
          matchedBy: h.matchedBy,
          calculatorUrl: `https://invoicetariff.com/en/tariff-calculator?hts=${prettyHts(h.entry.hts8)}`,
        }));
        process.stdout.write(JSON.stringify({ ...ENVELOPE(), query, count: hits.length, hits }, null, 2) + "\n");
        break;
      }

      case "calc": {
        const hts = arg("--hts");
        const value = Number(arg("--value"));
        const origin = arg("--origin") ?? "CN";
        const mode = arg("--mode") ?? "sea";
        const units = Number(arg("--units") ?? 1);
        const freight = arg("--freight") ? Number(arg("--freight")) : 0;
        const locale = arg("--locale") ?? "en";
        const MODES = ["sea", "air", "express", "postal"];
        if (!hts) fail("calc needs --hts <code>");
        if (!Number.isFinite(value) || value <= 0) fail("calc needs --value <USD> greater than 0");
        if (!MODES.includes(mode)) fail(`--mode must be one of: ${MODES.join(" | ")} (got "${mode}")`);
        const result = calculateLandedCost(fullRuleset, {
          hts,
          value,
          originCountry: origin,
          destCountry: arg("--dest"),
          entryDate: arg("--entry-date") ?? today(),
          mode,
          units,
          weightKg: arg("--weight") ? Number(arg("--weight")) : undefined,
          freight,
          targetMargin: arg("--margin") ? Number(arg("--margin")) : undefined,
          manualEntry: has("--manual") || undefined,
          china301Table,
          locale,
        });
        const actionLinks = buildActionLinks({ hts, value, origin, units, freight, mode, locale });
        process.stdout.write(JSON.stringify({ ...ENVELOPE(), result, actionLinks }, null, 2) + "\n");
        break;
      }

      case "refund": {
        const entryDate = arg("--entry-date");
        if (!entryDate) fail("refund needs --entry-date YYYY-MM-DD");
        const liquidated = has("--liquidated");
        const liquidationDate = arg("--liquidation-date");
        const locale = arg("--locale") === "zh" ? "zh" : "en";
        if (liquidated && !liquidationDate) fail("--liquidated requires --liquidation-date YYYY-MM-DD");
        const result = assessRefundChannels(
          {
            entryDate,
            liquidated: liquidated || undefined,
            liquidationDate: liquidated ? liquidationDate : undefined,
          },
          arg("--as-of") ?? today(),
        );
        process.stdout.write(
          JSON.stringify(
            {
              ...ENVELOPE(),
              result,
              audit7501LocalUrl: `https://invoicetariff.com/${locale}/ieepa-refund`,
            },
            null,
            2,
          ) + "\n",
        );
        break;
      }

      case "changelog": {
        const limit = Number(arg("--limit") ?? 10);
        const entries = changelogEntries.slice(0, limit).map((e) => ({
          id: e.id,
          date: e.date,
          effectiveDate: e.effectiveDate ?? e.date,
          layer: e.layer,
          status: e.status,
          title: e.titleEn || e.title,
          detailUrl: `https://invoicetariff.com/en/radar/changelog/${e.id}`,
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
}
