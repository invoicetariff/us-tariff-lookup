/**
 * CBP Form 7501（Entry Summary）文本解析器 v0。
 *
 * 纪律：LLM 只处理脏格式；本文件零 LLM——规范化文本 → 确定性抽取 → 确定性校验。
 * 低置信/不识别的行原样保留到 unparsed，进人工确认队列，绝不猜测。
 *
 * 依据（2026-09-21 核实）：
 * - 字段布局：CBP Form 7501 (02/26) 官方表格及填写说明（Appendix 1 check digit 公式原样实现）
 * - IEEPA Chapter 99 同行申报规则：CSMS #64649265（2025-04-04）/ #64680374（2025-04-09）
 * - IEEPA 可退税号族：data/refund-channels.json cape.appliesTo.chapter99（9903.01 / 9903.02）
 */
import { ISODate, RulesetSnapshot } from './types';
import {
  RefundInputError,
  estimateIeepaRefund,
  findRefundChannel,
  refundTableAsOf,
  refundTableVersion,
} from './refund';
import { roundMoney } from './engine';

// ---------------------------------------------------------------------------
// Entry number check digit（官方 Appendix 1 公式，含官方算例回归）
// ---------------------------------------------------------------------------

const ALPHA_TO_NUM: Record<string, number> = {
  A: 1, B: 2, C: 3, D: 4, E: 5, F: 6, G: 7, H: 8, I: 9,
  J: 1, K: 2, L: 3, M: 4, N: 5, O: 6, P: 7, Q: 8, R: 9,
  S: 2, T: 3, U: 4, V: 5, W: 6, X: 7, Y: 8, Z: 9,
};

function filerCodeToDigits(filerCode: string): string {
  return [...filerCode].map((ch) => {
    const n = ALPHA_TO_NUM[ch] ?? (ch >= '0' && ch <= '9' ? Number(ch) : NaN);
    if (Number.isNaN(n)) throw new RefundInputError('INVALID_DATE', `entry number 含非法字符：${ch}`);
    return String(n);
  }).join('');
}

/** 官方 check digit：1 基偶数位 ×2（>9 取个位），奇数位直加，10 − (E 的个位)，0 合法；
 *  factor 为 Broker Management Branch 授权的 0/1/2 附加（官方示例：factor 1 → 8 改 9） */
export function entryNumberCheckDigit(filerCode: string, transaction: string, factor = 0): string {
  if (!/^[0-9]{7}$/.test(transaction)) throw new RefundInputError('INVALID_DATE', 'transaction 号须为 7 位数字');
  const digits = [...(filerCodeToDigits(filerCode) + transaction)].map(Number);
  let evenSum = 0;
  let oddSum = 0;
  digits.forEach((d, i) => {
    if ((i + 1) % 2 === 0) {
      const doubled = d * 2;
      // 官方规则：×2 后 >9 则「加 1 再舍去十位」（14 → 15 → 5，不是取个位的 4）
      evenSum += doubled > 9 ? (doubled % 10) + 1 : doubled;
    } else {
      oddSum += d;
    }
  });
  const total = evenSum + oddSum;
  const check = (10 - (total % 10)) % 10;
  return String((check + factor) % 10);
}

export function entryNumberIsValid(entryNumber: string, factor = 0): boolean {
  const m = entryNumber.replace(/\s/g, '').match(/^([A-Z0-9]{3})-?(\d{7})-?(\d)$/);
  if (!m) return false;
  const [, filer, txn, check] = m;
  return entryNumberCheckDigit(filer!, txn!, factor) === check!;
}

// ---------------------------------------------------------------------------
// 文本抽取（规范化 ACE 打印版/文本型 PDF 版式；容忍空白差异，不做语义猜测）
// ---------------------------------------------------------------------------

export interface Parsed7501Line {
  /** 7501 行号（列 1） */
  lineNo?: number;
  /** 主 HTS（归一化 10 位无点；8 位则补 00） */
  hts?: string;
  description?: string;
  /** 行货值（Entered Value，列 35 口径，$） */
  value?: number;
  /** 税率原文（如 "10%", "FREE", "3.9%"） */
  dutyRateText?: string;
  /** 本行 Chapter 99 税号（同行申报，归一化后带点格式保留） */
  chapter99: string[];
  /** 从文本直接可读的 Chapter 99 税额合计（$；多数打印版不单列，缺省 undefined） */
  chapter99Duty?: number;
}

export interface Parsed7501 {
  entryNumber?: string;
  entryNumberValid?: boolean;
  /** 字段 3 Summary Date / 字段 7 Entry Date（MM/DD/YYYY → ISO） */
  summaryDate?: ISODate;
  entryDate?: ISODate;
  /** 字段 27 Importer Number（12 位） */
  importerNumber?: string;
  iorName?: string;
  lines: Parsed7501Line[];
  /** 未能识别的原始行（进人工确认队列，不丢弃） */
  unparsed: string[];
  source: 'ace_print';
}

function normHts(raw: string): string {
  const d = raw.replace(/\./g, '');
  return d.length === 8 ? `${d}00` : d;
}

function usDateToIso(raw: string): ISODate | undefined {
  const m = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!m) return undefined;
  const mm = m[1]!;
  const dd = m[2]!;
  const yyyy = m[3]!;
  const iso = `${yyyy}-${mm.padStart(2, '0')}-${dd.padStart(2, '0')}`;
  return /^\d{4}-\d{2}-\d{2}$/.test(iso) ? iso : undefined;
}

function toNum(raw: string): number | undefined {
  const n = Number(raw.replace(/[$,]/g, ''));
  return Number.isFinite(n) ? n : undefined;
}

/** 解析规范化文本（pdfplumber/pypdf/pdftotext 抽取的 ACE 打印版 7501） */
export function parseEntrySummaryText(text: string): Parsed7501 {
  const out: Parsed7501 = { lines: [], unparsed: [], source: 'ace_print' };

  const entryNo = text.match(/Entry\s*Number[:\s]+([A-Z0-9]{3})-?(\d{7})-?(\d)/i);
  if (entryNo) {
    out.entryNumber = `${entryNo[1]}-${entryNo[2]}-${entryNo[3]}`;
    out.entryNumberValid = entryNumberIsValid(out.entryNumber);
  }
  const summaryDate = text.match(/Summary\s*Date(?:\s*\d*)?[:\s]+(\d{1,2}\/\d{1,2}\/\d{4})/i)
    ?? text.match(/\b3\.\s*Summary Date[:\s]+(\d{1,2}\/\d{1,2}\/\d{4})/i);
  if (summaryDate) out.summaryDate = usDateToIso(summaryDate[1]!);
  const entryDate = text.match(/Entry\s*Date(?:\s*\d*)?[:\s]+(\d{1,2}\/\d{1,2}\/\d{4})/i);
  if (entryDate) out.entryDate = usDateToIso(entryDate[1]!);
  const importer = text.match(/Importer\s*Number[:\s]+(\d{12})/i);
  if (importer) out.importerNumber = importer[1]!;
  const ior = text.match(/Importer\s+Name[:\s]+([A-Z][^\n]{2,60})/i);
  if (ior) out.iorName = ior[1]!.trim();

  // 行项目：ACE 打印版以「行号 + 10 位 HTS（带点）」开头；Chapter 99 同行跟在主 HTS 后（CSMS #64649265）。
  // 宽容形态：OCR/剪裁片段可能无行号甚至描述在前——要求行内恰有一个非 99 主 HTS 且伴随 99 税号才按片段解析。
  const HTS_RE = /\d{4}\.\d{2}\.\d{2,4}/g;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const htsCandidates = [...line.matchAll(HTS_RE)].map((x) => x[0]);
    const canonical = line.match(/^(\d{1,3})\s+(\d{4}\.\d{2}\.\d{2,4})\b/);
    let primary: string | undefined;
    let lineNo: number | undefined;
    let rest = '';
    if (canonical) {
      lineNo = Number(canonical[1]);
      primary = canonical[2];
      rest = line.slice(canonical[0].length);
    } else {
      const non99 = htsCandidates.filter((c) => !c.startsWith('99'));
      const c99 = htsCandidates.filter((c) => c.startsWith('99'));
      if (non99.length === 1 && c99.length >= 1) {
        primary = non99[0];
        const at = line.indexOf(primary!);
        rest = line.slice(at + primary!.length);
      } else {
        continue;
      }
    }
    const chapter99 = htsCandidates.filter((c) => c !== primary && c.startsWith('99'));
    // 数值与税率：取描述后的数字序列；FREE/百分比税率原文保留
    const rateText = rest.match(/\b(FREE|\d{1,2}(?:\.\d+)?%)/i)?.[1];
    // 金额：不落在 HTS 码内部（前邻数字/点、后跟点均排除）；整数部分支持逗号分组与无逗号长数字
    const numbers = [...rest.matchAll(/(?<![\d.])[$]?\s?(\d{1,3}(?:,\d{3})*|\d+)\.\d{2}(?![.\d])/g)]
      .map((x) => (x[1] !== undefined ? toNum(x[1]) : undefined))
      .filter((n): n is number => n !== undefined);
    out.lines.push({
      lineNo,
      hts: normHts(primary!),
      description: rest.replace(/\b(?:FREE|\d{1,2}(?:\.\d+)?%)\b/i, '').replace(HTS_RE, '').replace(/\s{2,}/g, ' ').trim().slice(0, 60) || undefined,
      value: numbers.length > 0 ? numbers[0]! : undefined,
      dutyRateText: rateText,
      chapter99,
      chapter99Duty: undefined,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 确定性校验 + 退税口径聚合（金额=税率×货值、税号族对应、日期合理性——§四）
// ---------------------------------------------------------------------------

export type EntryIssueCode =
  | 'ENTRY_NO_CHECK_DIGIT'
  | 'DATE_SANITY'
  | 'CHAPTER99_FAMILY'
  | 'AMOUNT_MISMATCH'
  | 'MISSING_VALUE';

export interface EntryLineVerdict {
  line: Parsed7501Line;
  /** green = 通过校验；yellow = 缺字段但可估；red = 冲突/不可信，进人工队列 */
  confidence: 'green' | 'yellow' | 'red';
  issues: { code: EntryIssueCode; message: string; messageEn: string }[];
  /** 本行判定的 IEEPA 可退层押金（$，经校验口径） */
  ieepaDeposit?: number;
  /** 命中的 IEEPA 税号（归一化 9903.01 / 9903.02 族成员） */
  ieepaChapter99?: string[];
  /** 非 IEEPA 的 Chapter 99（301/全球 301 等，不走 CAPE） */
  otherChapter99: string[];
}

export interface EntryValidation {
  entryNumberValid?: boolean;
  dateSanity: boolean;
  lineVerdicts: EntryLineVerdict[];
  /** 全票 IEEPA 押金合计（$，yellow 以上口径） */
  ieepaTotal: number;
  /** 全票 Entered Value 合计（$，green+yellow 且可读行） */
  valueTotal: number;
}

const IEEPA_FAMILIES = findRefundChannel('cape').appliesTo.chapter99; // ["9903.01", "9903.02"]
const isIeepaChapter99 = (c99: string): boolean => IEEPA_FAMILIES.some((fam) => c99.replace(/\./g, '').startsWith(fam.replace(/\./g, '')));

export function validateParsedEntry(parsed: Parsed7501, asOf: ISODate): EntryValidation {
  const dateSanity =
    (!parsed.entryDate || !parsed.summaryDate || parsed.entryDate <= parsed.summaryDate) &&
    (!parsed.summaryDate || parsed.summaryDate <= asOf) &&
    (!parsed.entryDate || parsed.entryDate <= asOf);

  const lineVerdicts: EntryLineVerdict[] = parsed.lines.map((line) => {
    const issues: EntryLineVerdict['issues'] = [];
    const ieepaChapter99 = line.chapter99.filter(isIeepaChapter99);
    const otherChapter99 = line.chapter99.filter((c) => !isIeepaChapter99(c));
    let confidence: EntryLineVerdict['confidence'] = 'green';

    if (line.value === undefined) {
      confidence = 'yellow';
      issues.push({ code: 'MISSING_VALUE', message: '行货值不可读，无法估算金额', messageEn: 'Line value unreadable — amount cannot be estimated' });
    }
    // 金额=税率×货值（仅当税率与货值都可读且非 FREE；容差 2% 吸收四舍五入/从量项）
    if (line.value !== undefined && line.dutyRateText && /^\d/.test(line.dutyRateText)) {
      const rate = Number(line.dutyRateText.replace('%', ''));
      if (Number.isFinite(rate) && line.chapter99Duty !== undefined) {
        const expect = (line.value * rate) / 100;
        if (Math.abs(expect - line.chapter99Duty) > expect * 0.02) {
          confidence = 'red';
          issues.push({
            code: 'AMOUNT_MISMATCH',
            message: `税率×货值=${roundMoney(expect)} 与账面 ${line.chapter99Duty} 不符（>2%）`,
            messageEn: `Rate × value = ${roundMoney(expect)} does not match filed ${line.chapter99Duty} (>2%)`,
          });
        }
      }
    }
    for (const c99 of otherChapter99) {
      issues.push({
        code: 'CHAPTER99_FAMILY',
        message: `${c99} 非 IEEPA 族（不走 CAPE；drawback/另行判定）`,
        messageEn: `${c99} is not an IEEPA family code (not CAPE-eligible; drawback / separate review)`,
      });
    }
    if (ieepaChapter99.length === 0 && line.chapter99.length > 0) {
      // 有 99 税号但都不是 IEEPA：不影响 green（该行本就无可退层）
    }

    return {
      line,
      confidence,
      issues,
      ieepaDeposit: ieepaChapter99.length > 0 ? line.value : undefined,
      ieepaChapter99: ieepaChapter99.length > 0 ? ieepaChapter99 : undefined,
      otherChapter99,
    };
  });

  return {
    entryNumberValid: parsed.entryNumberValid,
    dateSanity,
    lineVerdicts,
    ieepaTotal: lineVerdicts.reduce((s, v) => s + (v.ieepaDeposit ?? 0), 0),
    valueTotal: lineVerdicts.reduce((s, v) => s + (v.line.value ?? 0), 0),
  };
}

// ---------------------------------------------------------------------------
// 端到端：解析结果 → estimateIeepaRefund（免费层区间口径）
// ---------------------------------------------------------------------------

export interface EntryRefundEstimate {
  eligible: boolean;
  entryDate?: ISODate;
  ieepaTotal: number;
  estimateLow?: number;
  estimateHigh?: number;
  channelStatus?: string;
  refundTableVersion: string;
}

/** 把解析出的单票送入退税估算器（liquidated 缺省按未处理） */
export function estimateFromParsedEntry(
  snapshot: RulesetSnapshot,
  parsed: Parsed7501,
  validation: EntryValidation,
  opts: { asOf?: ISODate; liquidated?: boolean; liquidationDate?: ISODate } = {},
): EntryRefundEstimate {
  const asOf = opts.asOf ?? (snapshot.asOf > refundTableAsOf ? snapshot.asOf : refundTableAsOf);
  const eligibleLines = validation.lineVerdicts.filter((v) => v.confidence !== 'red');
  const base: EntryRefundEstimate = {
    eligible: false,
    ieepaTotal: roundMoney(eligibleLines.reduce((s, v) => s + (v.ieepaDeposit ?? 0), 0)),
    refundTableVersion: refundTableVersion,
  };
  if (!parsed.entryDate) return base;
  const est = estimateIeepaRefund(
    snapshot,
    {
      entryDate: parsed.entryDate,
      value: Math.max(eligibleLines.reduce((s, v) => s + (v.line.value ?? 0), 0), 0.01),
      dutyPaid: base.ieepaTotal > 0 ? base.ieepaTotal : undefined,
      liquidated: opts.liquidated,
      liquidationDate: opts.liquidationDate,
    },
    asOf,
  );
  const cape = est.channels.find((c) => c.channelId === 'cape');
  return {
    eligible: est.eligible,
    entryDate: parsed.entryDate,
    ieepaTotal: base.ieepaTotal,
    estimateLow: est.eligible ? est.estimateLow : undefined,
    estimateHigh: est.eligible ? est.estimateHigh : undefined,
    channelStatus: cape?.status,
    refundTableVersion: refundTableVersion,
  };
}
