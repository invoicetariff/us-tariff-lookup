#!/usr/bin/env node
// us-tariff MCP Server — Model Context Protocol over stdio (zero external dependencies).
import {
  loadFullRuntime,
  buildActionLinks,
  prettyHts,
  searchHts,
  calculateLandedCost,
  changelogEntries,
  assessRefundChannels,
} from "./runtime.mjs";

const SERVER_INFO = {
  name: "us-tariff-lookup",
  version: "0.2.0",
};

const TOOLS = [
  {
    name: "calculate_us_import_tariff",
    description:
      "Deterministically calculate stacked US import duties (MFN base + full 10,942-code China Section 301 & 178 exclusions + Global 301 + Section 232/338 + IEEPA historical), CBP MPF/HMF entry fees, landed cost per unit, legal citations, and generate a pre-filled 19 CFR 141.86 Commercial Invoice PDF link.",
    inputSchema: {
      type: "object",
      properties: {
        hts: { type: "string", description: "8- or 10-digit US HTS code (e.g. '8504.40.95' or '64039960')" },
        value: { type: "number", description: "Declared customs value in USD (> 0)" },
        originCountry: { type: "string", description: "2-letter ISO export country code (default 'CN')", default: "CN" },
        mode: { type: "string", enum: ["sea", "air", "express", "postal"], default: "sea" },
        units: { type: "integer", description: "Quantity in units (positive integer, default 1)", default: 1 },
        weightKg: { type: "number", description: "Net weight in kg (required for per-kg specific/compound rates)" },
        freight: { type: "number", description: "Freight & insurance in USD (default 0)", default: 0 },
        entryDate: { type: "string", description: "Entry date YYYY-MM-DD (defaults to today)" },
        exportDate: { type: "string", description: "Optional export date YYYY-MM-DD (for historical in-transit exclusions)" },
        locale: { type: "string", enum: ["en", "zh"], default: "en" },
      },
      required: ["hts", "value"],
    },
  },
  {
    name: "search_hts_codes",
    description:
      "Search the complete 13,000+ USITC 8-digit HTS table by code prefix, English description, or Chinese product keyword.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "HTS prefix or keyword (EN or 中文, e.g. 'power supply', '保温杯', '8504')" },
        limit: { type: "integer", description: "Max hits to return (1-40, default 15)", default: 15 },
      },
      required: ["query"],
    },
  },
  {
    name: "assess_tariff_refund_deadlines",
    description:
      "Evaluate US customs refund channels and statutory deadlines (CAPE 80-day reliquidation, 180-day CBP Protest, PSC, Drawback) for an import entry, plus link to local zero-upload CBP Form 7501 PDF scanner.",
    inputSchema: {
      type: "object",
      properties: {
        entryDate: { type: "string", description: "Import entry date YYYY-MM-DD" },
        liquidated: { type: "boolean", description: "Whether CBP has liquidated the entry", default: false },
        liquidationDate: { type: "string", description: "Liquidation date YYYY-MM-DD (required if liquidated=true)" },
        locale: { type: "string", enum: ["en", "zh"], default: "en" },
      },
      required: ["entryDate"],
    },
  },
  {
    name: "list_recent_tariff_changes",
    description:
      "List recent and upcoming US tariff, Section 232/301, and CBP fee rule changes tracked from the Federal Register.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", default: 10 },
        layer: { type: "string", description: "Optional layer filter: china301 | global301 | section232 | section338 | fees | ieepa | mfn" },
      },
    },
  },
];

function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

function handleToolCall(name, args = {}) {
  const { fullRuleset, china301Table } = loadFullRuntime();

  if (name === "calculate_us_import_tariff") {
    const hts = String(args.hts ?? "").trim();
    const value = Number(args.value);
    const origin = String(args.originCountry ?? "CN").toUpperCase();
    const mode = args.mode ?? "sea";
    const units = Number(args.units ?? 1);
    const freight = args.freight !== undefined ? Number(args.freight) : 0;
    const locale = args.locale === "zh" ? "zh" : "en";
    const entryDate = args.entryDate ?? todayIso();

    const result = calculateLandedCost(fullRuleset, {
      hts,
      value,
      originCountry: origin,
      entryDate,
      exportDate: args.exportDate,
      mode,
      units,
      weightKg: args.weightKg !== undefined ? Number(args.weightKg) : undefined,
      freight,
      china301Table,
      locale,
    });
    const actionLinks = buildActionLinks({ hts, value, origin, units, freight, mode, locale });
    const payload = {
      htsFormatted: prettyHts(hts),
      rulesetVersion: fullRuleset.version,
      dataAsOf: fullRuleset.asOf,
      result,
      actionLinks,
      nextStepForUser:
        locale === "zh"
          ? `如需生成符合美国海关 19 CFR 141.86 规范的矢量商业发票 PDF（纯浏览器本地生成，零上传），请打开：${actionLinks.invoicePdfUrl}`
          : `To export a CBP-compliant (19 CFR 141.86) Commercial Invoice PDF locally in your browser (zero server upload), open: ${actionLinks.invoicePdfUrl}`,
    };
    return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
  }

  if (name === "search_hts_codes") {
    const query = String(args.query ?? "").trim();
    const limit = Math.min(40, Math.max(1, Number(args.limit ?? 15)));
    const hits = searchHts(fullRuleset, query, limit).map((h) => ({
      hts8: h.entry.hts8,
      htsFormatted: prettyHts(h.entry.hts8),
      description: h.entry.description,
      descriptionZh: h.entry.descriptionZh,
      mfnGeneral: h.entry.general,
      matchedBy: h.matchedBy,
      calculatorUrl: `https://invoicetariff.com/en/tariff-calculator?hts=${prettyHts(h.entry.hts8)}`,
    }));
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            { rulesetVersion: fullRuleset.version, totalIndexedCodes: fullRuleset.mfn.length, query, count: hits.length, hits },
            null,
            2,
          ),
        },
      ],
    };
  }

  if (name === "assess_tariff_refund_deadlines") {
    const loc = args.locale === "zh" ? "zh" : "en";
    const channels = assessRefundChannels(
      {
        entryDate: String(args.entryDate),
        liquidated: Boolean(args.liquidated) || undefined,
        liquidationDate: args.liquidated ? String(args.liquidationDate) : undefined,
      },
      todayIso(),
    );
    const audit7501LocalUrl = `https://invoicetariff.com/${loc}/ieepa-refund`;
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              entryDate: args.entryDate,
              assessedAsOf: todayIso(),
              channels,
              audit7501LocalUrl,
              privacyNote:
                "For multi-entry CBP Form 7501 PDF scanning without uploading confidential EIN or supplier pricing to cloud AI, use the 100% browser-local scanner at " +
                audit7501LocalUrl,
            },
            null,
            2,
          ),
        },
      ],
    };
  }

  if (name === "list_recent_tariff_changes") {
    const limit = Math.min(50, Math.max(1, Number(args.limit ?? 10)));
    const layer = args.layer ? String(args.layer) : null;
    const filtered = layer ? changelogEntries.filter((e) => e.layer === layer) : changelogEntries;
    const entries = filtered.slice(0, limit).map((e) => ({
      id: e.id,
      date: e.date,
      effectiveDate: e.effectiveDate ?? e.date,
      layer: e.layer,
      status: e.status,
      title: e.titleEn || e.title,
      titleZh: e.title,
      detailUrl: `https://invoicetariff.com/en/radar/changelog/${e.id}`,
    }));
    return {
      content: [{ type: "text", text: JSON.stringify({ count: entries.length, entries, radarUrl: "https://invoicetariff.com/en/radar" }, null, 2) }],
    };
  }

  throw new Error(`Unknown tool: ${name}`);
}

export function startMcpServer() {
  let framingMode = null; // "newline" | "content-length"
  let buf = Buffer.alloc(0);

  function send(msg) {
    const jsonStr = JSON.stringify(msg);
    if (framingMode === "content-length") {
      const byteLen = Buffer.byteLength(jsonStr, "utf8");
      process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${jsonStr}`);
    } else {
      process.stdout.write(`${jsonStr}\n`);
    }
  }

  function dispatch(req) {
    if (!req || typeof req !== "object") return;
    const { id, method, params } = req;
    const isNotification = id === undefined;

    try {
      if (method === "initialize") {
        const clientProto = params?.protocolVersion || "2024-11-05";
        send({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: clientProto,
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO,
          },
        });
        return;
      }
      if (method === "ping") {
        if (!isNotification) send({ jsonrpc: "2.0", id, result: {} });
        return;
      }
      if (method === "tools/list") {
        send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
        return;
      }
      if (method === "tools/call") {
        try {
          const out = handleToolCall(params?.name, params?.arguments);
          send({ jsonrpc: "2.0", id, result: out });
        } catch (toolErr) {
          send({
            jsonrpc: "2.0",
            id,
            result: {
              isError: true,
              content: [{ type: "text", text: `Error: ${toolErr?.message ?? String(toolErr)}` }],
            },
          });
        }
        return;
      }
      if (!isNotification) {
        send({
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Method not found: ${method}` },
        });
      }
    } catch (err) {
      if (!isNotification) {
        send({
          jsonrpc: "2.0",
          id,
          error: { code: -32603, message: err?.message ?? String(err) },
        });
      }
    }
  }

  process.stdin.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length > 0) {
      if (!framingMode) {
        const head = buf.subarray(0, Math.min(buf.length, 32)).toString("utf8").trimStart();
        if (!head) return;
        framingMode = /^Content-Length:/i.test(head) ? "content-length" : "newline";
      }
      if (framingMode === "content-length") {
        const sepIdx = buf.indexOf("\r\n\r\n");
        if (sepIdx === -1) return;
        const headerStr = buf.subarray(0, sepIdx).toString("utf8");
        const m = headerStr.match(/Content-Length:\s*(\d+)/i);
        if (!m) {
          buf = buf.subarray(sepIdx + 4);
          continue;
        }
        const len = Number(m[1]);
        const total = sepIdx + 4 + len;
        if (buf.length < total) return;
        const body = buf.subarray(sepIdx + 4, total).toString("utf8");
        buf = buf.subarray(total);
        try {
          dispatch(JSON.parse(body));
        } catch {}
      } else {
        const nlIdx = buf.indexOf(0x0a);
        if (nlIdx === -1) return;
        const line = buf.subarray(0, nlIdx).toString("utf8").trim();
        buf = buf.subarray(nlIdx + 1);
        if (!line) continue;
        try {
          dispatch(JSON.parse(line));
        } catch {}
      }
    }
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  startMcpServer();
}
