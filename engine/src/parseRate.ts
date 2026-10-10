/**
 * USITC general 列税率表达式解析器。
 *
 * 格式清单，解析失败一律降级 unsupported，绝不猜：
 *   免税       Free                  → 0
 *   从价       17.6%                 → V × 17.6%
 *   从量(kg)   37.5¢/kg              → weight × $0.375
 *   从量(件)   61¢ each              → units × $0.61
 *   复合(kg)   3.9% + 6.6¢/kg        → V×3.9% + weight×$0.066
 *   复合(件)   61¢ each + 4.4% …     → units×$0.61 + V×4.4%（% 项原文多限定部件基础，
 *                                        引擎层带近似提示，见 engine.ts mfn note）
 *   复杂       配额 / see 9902.xx /  → unsupported（走降级路径）
 *              多部件分别计税等
 */

export type ParsedRate =
  | { kind: 'free' }
  | { kind: 'adValorem'; ratePct: number; raw: string }
  | { kind: 'specific'; amountPerKgUsd: number; raw: string }
  | { kind: 'specificUnit'; amountPerUnitUsd: number; raw: string }
  | { kind: 'compound'; ratePct: number; amountPerKgUsd: number; raw: string }
  | { kind: 'compoundUnit'; ratePct: number; amountPerUnitUsd: number; unitFirst: boolean; raw: string }
  | { kind: 'unsupported'; raw: string; reason: string; reasonEn: string };

/** 归一化：去首尾空格、压空白、统一小写（保留 ¢/$ 原样） */
function normalize(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ').toLowerCase();
}

/** 提取全部从价项（含位置，供 label 语序与多部件判定）：`17.6%` */
function extractAdValoremMatches(s: string): { ratePct: number; index: number }[] {
  return [...s.matchAll(/(\d+(?:\.\d+)?)\s*%/g)].map((m) => ({
    ratePct: Number(m[1]),
    index: m.index ?? 0,
  }));
}

/** 提取从量项(kg)：`37.5¢/kg`、`6.6 cents per kg`、`$1.25/kg` */
function extractSpecificPerKg(s: string): { amountPerKgUsd: number } | null {
  // ¢/cents 在数字后：37.5¢/kg
  let m = s.match(/(\d+(?:\.\d+)?)\s*(?:¢|cents?)\s*(?:\/|per\s+)\s*kg/);
  if (m) return { amountPerKgUsd: Number(m[1]) / 100 };
  // $ 在数字前：$1.25/kg
  m = s.match(/\$(\d+(?:\.\d+)?)\s*(?:\/|per\s+)\s*kg/);
  if (m) return { amountPerKgUsd: Number(m[1]) };
  return null;
}

/** 提取从量项(件)：`61¢ each`、`40 cents each`、`$1.61 each`（含位置供语序判定） */
function extractSpecificPerUnit(s: string): { amountPerUnitUsd: number; index: number } | null {
  let m = s.match(/(\d+(?:\.\d+)?)\s*(?:¢|cents?)\s+each/);
  if (m) return { amountPerUnitUsd: Number(m[1]) / 100, index: m.index ?? 0 };
  m = s.match(/\$(\d+(?:\.\d+)?)\s+each/);
  if (m) return { amountPerUnitUsd: Number(m[1]), index: m.index ?? 0 };
  return null;
}

/** 复杂格式特征词（配额、指向其他税号、公告依赖）——直接降级 */
const UNSUPPORTED_PATTERNS: { re: RegExp; reason: string; reasonEn: string }[] = [
  { re: /see\s+\d/, reason: '指向其他税号（see XXXX）', reasonEn: 'points to another code (see XXXX)' },
  { re: /\bquota\b/, reason: '关税配额（quota）', reasonEn: 'tariff-rate quota' },
  { re: /\bnote\b/, reason: '依赖章节注释（note）', reasonEn: 'depends on chapter notes' },
  { re: /\bchapter\s*99\b/, reason: '依赖 Chapter 99 框架税目', reasonEn: 'depends on Chapter 99 framework provisions' },
];

export function parseRateExpression(raw: string): ParsedRate {
  const s = normalize(raw);

  if (s === '') {
    return { kind: 'unsupported', raw, reason: '空税率表达式', reasonEn: 'empty rate expression' };
  }

  // 免税：Free / Free (A, AU, BH, ...) —— 括号为特殊贸易计划备注，不影响 general 税率
  if (/^free(\s*\([^)]*\))?$/.test(s)) {
    return { kind: 'free' };
  }

  for (const { re, reason, reasonEn } of UNSUPPORTED_PATTERNS) {
    if (re.test(s)) {
      return { kind: 'unsupported', raw, reason, reasonEn };
    }
  }

  const pctMatches = extractAdValoremMatches(s);
  const pct = pctMatches.length === 1 ? (pctMatches.at(0) ?? null) : null;
  const perKg = extractSpecificPerKg(s);
  const perUnit = extractSpecificPerUnit(s);

  // 多个从价项 = 按部件分别计税（如手表「X% on the case … + Y% on the battery」）——
  // 各部件价值占比未知，合并成一个 % 会错算，绝不猜
  if (pctMatches.length > 1) {
    return {
      kind: 'unsupported',
      raw,
      reason: '按部件分别计税（多个从价项各自基础）',
      reasonEn: 'component-level ad valorem rates with separate bases',
    };
  }
  // 每件与每公斤并存（未见过的格式）——不猜
  if (perUnit && perKg) {
    return {
      kind: 'unsupported',
      raw,
      reason: '同时含每件与每公斤从量项',
      reasonEn: 'both per-unit and per-kg specific terms',
    };
  }

  if (pct !== null && perKg !== null) {
    return { kind: 'compound', ratePct: pct.ratePct, amountPerKgUsd: perKg.amountPerKgUsd, raw };
  }
  if (pct !== null && perUnit !== null) {
    return {
      kind: 'compoundUnit',
      ratePct: pct.ratePct,
      amountPerUnitUsd: perUnit.amountPerUnitUsd,
      unitFirst: perUnit.index < pct.index,
      raw,
    };
  }
  if (pct !== null) {
    return { kind: 'adValorem', ratePct: pct.ratePct, raw };
  }
  if (perKg !== null) {
    return { kind: 'specific', amountPerKgUsd: perKg.amountPerKgUsd, raw };
  }
  if (perUnit !== null) {
    return { kind: 'specificUnit', amountPerUnitUsd: perUnit.amountPerUnitUsd, raw };
  }

  return { kind: 'unsupported', raw, reason: '无法识别的税率格式', reasonEn: 'unrecognized rate format' };
}

/** 税率标签（UI 展示用，保留原文风格；locale 仅影响 unsupported 降级标签） */
export function rateLabel(parsed: ParsedRate, locale: 'zh' | 'en' = 'zh'): string {
  switch (parsed.kind) {
    case 'free':
      return 'Free';
    case 'adValorem':
      return `${parsed.ratePct}%`;
    case 'specific':
      return `${fmtAmount(parsed.amountPerKgUsd)}/kg`;
    case 'specificUnit':
      return `${fmtAmount(parsed.amountPerUnitUsd)} each`;
    case 'compound':
      return `${parsed.ratePct}% + ${fmtAmount(parsed.amountPerKgUsd)}/kg`;
    case 'compoundUnit':
      return parsed.unitFirst
        ? `${fmtAmount(parsed.amountPerUnitUsd)} each + ${parsed.ratePct}%`
        : `${parsed.ratePct}% + ${fmtAmount(parsed.amountPerUnitUsd)} each`;
    case 'unsupported':
      return locale === 'en' ? 'Non-simple' : '复杂税目';
  }
}

/** 金额展示：<100¢ 显示 ¢，≥100¢ 显示 $；先对冲浮点误差再格式化 */
function fmtAmount(amountUsd: number): string {
  const cents = Math.round(amountUsd * 100 * 1e6) / 1e6;
  if (cents >= 100) {
    return `$${Math.round(amountUsd * 1e6) / 1e6}`;
  }
  return `${cents}¢`;
}

export interface RateEvaluation {
  /** 税额（$）；无法计算时为 null */
  amount: number | null;
  /** true = 需要净重才能计算（从量/复合缺重） */
  needsWeight: boolean;
  /** true = 需要件数才能计算（每件从量/复合缺件数） */
  needsUnits?: boolean;
  /** unsupported 时的降级原因 */
  unsupportedReason?: string;
}

/**
 * 按 USITC general 列表达式的运算语义求值。
 * @param valueV 申报价值（USD）
 * @param weightKg 净重（kg），从量/复合(kg)时必填
 * @param units 件数，从量/复合(each)时必填
 */
export function evaluateRate(parsed: ParsedRate, valueV: number, weightKg?: number, units?: number): RateEvaluation {
  switch (parsed.kind) {
    case 'free':
      return { amount: 0, needsWeight: false };
    case 'adValorem':
      return { amount: (valueV * parsed.ratePct) / 100, needsWeight: false };
    case 'specific':
      if (weightKg === undefined || weightKg === null) return { amount: null, needsWeight: true };
      return { amount: weightKg * parsed.amountPerKgUsd, needsWeight: false };
    case 'specificUnit':
      if (units === undefined || units === null) return { amount: null, needsWeight: false, needsUnits: true };
      return { amount: units * parsed.amountPerUnitUsd, needsWeight: false };
    case 'compound':
      if (weightKg === undefined || weightKg === null) return { amount: null, needsWeight: true };
      return {
        amount: (valueV * parsed.ratePct) / 100 + weightKg * parsed.amountPerKgUsd,
        needsWeight: false,
      };
    case 'compoundUnit':
      if (units === undefined || units === null) return { amount: null, needsWeight: false, needsUnits: true };
      return {
        amount: (valueV * parsed.ratePct) / 100 + units * parsed.amountPerUnitUsd,
        needsWeight: false,
      };
    case 'unsupported':
      return { amount: null, needsWeight: false, unsupportedReason: parsed.reason };
  }
}
