/**
 * 对华 301 全量清单解析器。
 *
 * 数据来自版本化快照 engine/data/china301-full.json（以 HTSUS 第 99 章第三子章七个版本差分 + USTR 联邦公报公告原文为准），体量约 250 KB，
 * 不并入 ruleset-seed，而是经 CalcInput.china301Table 注入——与 MFN 全量库的 mfnEntry 注入同一思路。
 * 本模块是纯函数：不读文件、不持状态（仅按表对象缓存索引），税率一律取自表内，不在此硬编码。
 *
 * 口径：
 * - 清单的法定边界是 8 位子目；`lines` 给出按 10 位统计号偏离 8 位默认口径的例外行
 * - 复审加成是「替代」而非「叠加」：某税目自复审类目生效日起离开原清单，全表只保留一个在册层
 * - 现行排除为「10 位统计号 + 产品描述」级：只有描述即统计号本身（whole）才按整行豁免
 */
import type { ISODate, SourceRef } from './types';

export type China301ListTag = '1' | '2' | '3' | '3P' | '4A' | '4B';

export interface China301Segment {
  from: ISODate;
  to?: ISODate;
  rate: number;
  chapter99: string;
  legalBasis: string;
  source: SourceRef;
}

export interface China301ListDef {
  name: string;
  nameEn: string;
  segments: China301Segment[];
  chapter99?: string;
  /** List 4B：原定税率从未生效 */
  suspended?: { since: ISODate; legalBasis: string; source: SourceRef };
}

export interface China301ReviewDef {
  note31: string | null;
  name: string;
  nameEn: string;
  segments: China301Segment[];
  /** 已公告的未来税率变动（幅度待公布） */
  scheduled?: { on: ISODate; rate: number | null; note: string; source: SourceRef };
  /** 适用范围说明（预告类目） */
  note?: string;
  noteEn?: string;
}

/** 税目口径：仅清单归属；或 [清单归属 | null, [[复审生效日, 复审税号], …]] */
export type China301CodeSpec = China301ListTag | [China301ListTag | null, [ISODate, string][]];

export interface China301ExclusionItem {
  ref: string;
  list: China301ListTag;
  ch99: string;
  from: ISODate;
  to: ISODate;
  /** 现行 10 位统计号（无点） */
  srns: string[];
  /** true = 排除描述即统计号本身（整行豁免） */
  whole: boolean;
  desc: string;
  /** true = 已过期的历史排除波次（note 20(h)–(uuu)），仅在历史申报日窗口内生效 */
  historical?: boolean;
}

/**
 * 在途过渡税率段（如 9903.88.09）：税率上调采用「入境 + 出口」双条件时，落在本段入境窗口内、
 * 出口早于 exportBefore 的货物按 rate（上调前税率）计征。判定依赖出口日期（CalcInput.exportDate）。
 */
export interface China301Transition {
  chapter99: string;
  list: China301ListTag;
  rate: number;
  entryFrom: ISODate;
  entryTo: ISODate;
  exportBefore: ISODate;
  legalBasis: string;
  source: SourceRef;
  note: string;
  noteEn: string;
}

/** 一个已过期历史排除波次（HTSUS note 20 子段，heading 9903.88.05–68） */
export interface China301ExclusionWave {
  ref: string;
  list: China301ListTag;
  ch99: string;
  /** 窗口下界 = 所豁免清单的 duty 生效日（逐项授予生效日未建模，见 history.note） */
  from: ISODate;
  /** 官方最终有效日；无成文日期的波次不设且 undated=true，引擎不参与计算 */
  to?: ISODate;
  undated?: boolean;
  /** 波次 (o) 等到期日取自 HTSUS 编者注时标注出处 */
  toSrc?: string;
  /** 授予/程序 FR 引用（HTSUS 波次段头注明的引用） */
  grantFr: string[];
  /** 整行豁免统计号（描述即统计号本身，无点 10 位） */
  whole: string[];
  /** 描述限定统计号（无点 10 位；描述见 history.descs） */
  desc: string[];
}

/** 已过期历史排除波次整体（exclusions.history） */
export interface China301ExclusionsHistory {
  waveCount: number;
  itemCount: number;
  deletedItems: number;
  descOnlyItems: number;
  wholeItems: number;
  descItems: number;
  statCount: number;
  note: string;
  noteEn: string;
  source: SourceRef;
  extensionSource?: SourceRef;
  /** 描述池：统计号 → 描述文本（截断至 history.note 所述长度，一码多条时取第一条提示） */
  descs: Record<string, string[] | undefined>;
  waves: China301ExclusionWave[];
}

export interface China301ArticleDef {
  /** 现行适用的复审税号（仅对所述商品） */
  review: string | null;
  /** 已公告、尚未生效的复审税号 */
  upcoming?: [ISODate, string][];
  note: string;
  noteEn: string;
}

export interface China301FullTable {
  version: string;
  asOf: ISODate;
  htsEdition: string;
  source: SourceRef;
  notes: string[];
  notesEn: string[];
  lists: Record<China301ListTag, China301ListDef>;
  review: Record<string, China301ReviewDef | undefined>;
  codes: Record<string, China301CodeSpec | null | undefined>;
  /** 非现行 8 位税目（种子 MFN 列表里的「6 位子目 + 00」占位码）→ 其现行子目的通行口径 */
  aliases: Record<string, China301CodeSpec | undefined>;
  lines: Record<string, Record<string, China301CodeSpec | null> | undefined>;
  articles: Record<string, China301ArticleDef | undefined>;
  /** 在途过渡税率段（税率上调双条件下的出口日期判定，如 9903.88.09） */
  transitions?: China301Transition[];
  exclusions: {
    count: number;
    validTo: ISODate;
    source: SourceRef;
    items: China301ExclusionItem[];
    /** 已过期的历史排除波次（note 20(h)–(uuu)），仅影响历史申报日回算 */
    history?: China301ExclusionsHistory;
  };
}

/** 解析后的税段：带归属（清单 / 复审税号）与展示名 */
export interface China301ResolvedSegment extends China301Segment {
  list?: China301ListTag;
  review?: string;
  name: string;
  nameEn: string;
  /** 已公告的后续税率变动（幅度待公布） */
  scheduled?: China301ReviewDef['scheduled'];
  /** 商品描述级适用范围（article 类目） */
  articleNote?: { note: string; noteEn: string };
  /** 复审税号的适用范围/叠加说明（预告类目） */
  scopeNote?: { zh?: string; en?: string };
}

export interface China301SplitLine {
  suffix: string;
  tag: China301ListTag | null;
  /** 该统计号在查询日的税率（null = 无 301 税） */
  rate: number | null;
  suspended: boolean;
}

export interface China301CodeView {
  /** 全时间线上的全部税段（按生效日排序） */
  timeline: China301ResolvedSegment[];
  /** 输入是 10 位且命中了 `lines` 例外行 */
  exactLine: boolean;
  /** 输入是 8 位且该子目按统计号分属不同口径 */
  splitLines: China301SplitLine[] | null;
  article: China301ArticleDef | null;
  /** 输入口径的清单归属（null = 不在任何清单 / 仅复审覆盖） */
  tag: China301ListTag | null;
  /** 查询日无任何在册税段且归属为已暂停的 List 4B（从未生效） */
  suspended: boolean;
  /** 查询日有效、且命中输入统计号的现行排除项（仅 10 位输入） */
  lineExclusions: China301ExclusionItem[];
  /** 查询日有效、挂在该 8 位码其他统计号下的现行排除项（仅 8 位输入） */
  subheadingExclusions: China301ExclusionItem[];
  /** 查询日有效、命中输入统计号的已过期历史排除波次项（仅 10 位输入） */
  histLineExclusions: China301ExclusionItem[];
  /** 查询日有效、挂在该 8 位码下的历史排除波次项（仅 8 位输入） */
  histSubheadingExclusions: China301ExclusionItem[];
}

interface TableIndex {
  exclusionsBySrn: Map<string, China301ExclusionItem[]>;
  exclusionsByCode: Map<string, China301ExclusionItem[]>;
}

const indexCache = new WeakMap<China301FullTable, TableIndex>();

function push(map: Map<string, China301ExclusionItem[]>, key: string, item: China301ExclusionItem): void {
  const bucket = map.get(key);
  if (bucket) bucket.push(item);
  else map.set(key, [item]);
}

function indexOf(table: China301FullTable): TableIndex {
  let idx = indexCache.get(table);
  if (!idx) {
    const bySrn = new Map<string, China301ExclusionItem[]>();
    const byCode = new Map<string, China301ExclusionItem[]>();
    const items = [...table.exclusions.items, ...historyItems(table)];
    for (const item of items) {
      for (const srn of item.srns) {
        push(bySrn, srn, item);
        const code8 = srn.slice(0, 8);
        if (!(byCode.get(code8) ?? []).includes(item)) push(byCode, code8, item);
      }
    }
    idx = { exclusionsBySrn: bySrn, exclusionsByCode: byCode };
    indexCache.set(table, idx);
  }
  return idx;
}

/** 历史波次 → 排除项展平：仅成文日期（有 to 且非 undated）的波次参与计算 */
function historyItems(table: China301FullTable): China301ExclusionItem[] {
  const hist = table.exclusions.history;
  if (!hist) return [];
  const out: China301ExclusionItem[] = [];
  for (const w of hist.waves) {
    if (w.undated || !w.to) continue;
    const base = { ref: w.ref, list: w.list, ch99: w.ch99, from: w.from, to: w.to, historical: true };
    for (const srn of w.whole) {
      out.push({ ...base, srns: [srn], whole: true, desc: dottedSrn(srn) });
    }
    for (const srn of w.desc) {
      const text = hist.descs[srn]?.[0] ?? dottedSrn(srn);
      out.push({ ...base, srns: [srn], whole: false, desc: text });
    }
  }
  return out;
}

/** 10 位统计号（无点）→ 4.2.4 点分展示形 */
function dottedSrn(srn: string): string {
  return `${srn.slice(0, 4)}.${srn.slice(4, 6)}.${srn.slice(6)}`;
}

/** 前一日（ISO 日期串，按 UTC 算术，闭区间右端点开区间化用） */
export function dayBefore(date: ISODate): ISODate {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

/** 闭区间相交后的 [from, to]；to 为 undefined 表示无期末 */
function clip(
  from: ISODate,
  to: ISODate | undefined,
  floor: ISODate,
  ceiling: ISODate | undefined,
): [ISODate, ISODate | undefined] | null {
  const f = from > floor ? from : floor;
  let t = to;
  if (ceiling !== undefined && (t === undefined || ceiling < t)) t = ceiling;
  return t !== undefined && f > t ? null : [f, t];
}

function listTimeline(
  table: China301FullTable,
  tag: China301ListTag,
  until?: ISODate,
): China301ResolvedSegment[] {
  const def = table.lists[tag];
  const out: China301ResolvedSegment[] = [];
  for (const s of def.segments) {
    const window = clip(s.from, s.to, s.from, until);
    if (!window) continue;
    out.push({
      ...s,
      from: window[0],
      to: window[1],
      list: tag,
      name: def.name,
      nameEn: def.nameEn,
    });
  }
  return out;
}

function reviewTimeline(
  table: China301FullTable,
  heading: string,
  floor: ISODate,
  ceiling?: ISODate,
): China301ResolvedSegment[] {
  const def = table.review[heading];
  if (!def) return [];
  const out: China301ResolvedSegment[] = [];
  for (const s of def.segments) {
    const window = clip(s.from, s.to, floor, ceiling);
    if (!window) continue;
    out.push({
      ...s,
      from: window[0],
      to: window[1],
      review: heading,
      name: def.name,
      nameEn: def.nameEn,
      scheduled: window[1] === undefined ? def.scheduled : undefined,
      scopeNote: def.note !== undefined || def.noteEn !== undefined ? { zh: def.note, en: def.noteEn } : undefined,
    });
  }
  return out;
}

/** 一个税目口径在全时间线上的税段（清单税段在首个复审生效日前一日截止，复审税段依次接力） */
export function china301Timeline(
  table: China301FullTable,
  spec: China301CodeSpec | null | undefined,
): China301ResolvedSegment[] {
  if (spec === null || spec === undefined) return [];
  if (typeof spec === 'string') return listTimeline(table, spec);
  const [tag, transitions] = spec;
  if (transitions.length === 0) return tag === null ? [] : listTimeline(table, tag);
  const out =
    tag === null ? [] : listTimeline(table, tag, dayBefore(transitions[0]![0]));
  transitions.forEach(([from, heading], i) => {
    const next = transitions[i + 1];
    const ceiling = next ? dayBefore(next[0]) : undefined;
    out.push(...reviewTimeline(table, heading, from, ceiling));
  });
  return out;
}

export function china301SpecTag(
  spec: China301CodeSpec | null | undefined,
): China301ListTag | null {
  if (spec === null || spec === undefined) return null;
  return typeof spec === 'string' ? spec : spec[0];
}

/** 查询日有效的税段 */
export function activeChina301Segments(
  timeline: China301ResolvedSegment[],
  date: ISODate,
): China301ResolvedSegment[] {
  return timeline.filter((s) => s.from <= date && (s.to === undefined || date <= s.to));
}

/**
 * 解析一个 HTS 码（8 或 10 位）在对华 301 全量表中的口径。
 * 10 位输入命中例外行时按该统计号计算；未命中或 8 位输入按子目默认口径。
 */
export function getChina301CodeView(
  table: China301FullTable,
  hts: string,
  date: ISODate,
): China301CodeView {
  const digits = hts.replace(/\D/g, '');
  const code8 = digits.slice(0, 8);
  const suffix = digits.length >= 10 ? digits.slice(8, 10) : null;
  const overrides = table.lines[code8];
  const defaultSpec = table.codes[code8] ?? table.aliases[code8] ?? null;
  let spec = defaultSpec;
  let exactLine = false;
  if (suffix !== null && overrides && suffix in overrides) {
    spec = overrides[suffix] ?? null;
    exactLine = true;
  }
  const article = table.articles[code8] ?? null;
  const timeline = china301Timeline(table, spec);
  if (article) {
    if (article.review !== null) {
      timeline.push(...reviewTimeline(table, article.review, table.review[article.review]?.segments[0]?.from ?? '0000-01-01'));
    }
    for (const [from, heading] of article.upcoming ?? []) {
      for (const s of reviewTimeline(table, heading, from)) {
        timeline.push({ ...s, articleNote: { note: article.note, noteEn: article.noteEn } });
      }
    }
  }
  timeline.sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0));

  const tag = china301SpecTag(spec);
  let splitLines: China301SplitLine[] | null = null;
  if (suffix === null && overrides) {
    splitLines = Object.keys(overrides)
      .sort()
      .map((suf) => {
        const lineSpec = overrides[suf] ?? null;
        const lineTag = china301SpecTag(lineSpec);
        const active = activeChina301Segments(china301Timeline(table, lineSpec), date);
        return {
          suffix: suf,
          tag: lineTag,
          rate: active.length > 0 ? active[0]!.rate : null,
          suspended: lineTag === '4B' && active.length === 0,
        };
      });
  }

  const idx = indexOf(table);
  const inForce = (item: China301ExclusionItem): boolean => item.from <= date && date <= item.to;
  const allLine =
    suffix !== null ? (idx.exclusionsBySrn.get(digits) ?? []).filter(inForce) : [];
  const allSubheading =
    suffix === null ? (idx.exclusionsByCode.get(code8) ?? []).filter(inForce) : [];
  const isHist = (item: China301ExclusionItem): boolean => item.historical === true;

  return {
    timeline,
    exactLine,
    splitLines,
    article,
    tag,
    suspended: tag === '4B' && activeChina301Segments(timeline, date).length === 0,
    lineExclusions: allLine.filter((i) => !isHist(i)),
    subheadingExclusions: allSubheading.filter((i) => !isHist(i)),
    histLineExclusions: allLine.filter(isHist),
    histSubheadingExclusions: allSubheading.filter(isHist),
  };
}

/** 排除项豁免的清单归属（note 20(vvv)(iii) 同时豁免 9903.88.03 与 9903.88.04） */
export function china301ExemptTags(list: China301ListTag): China301ListTag[] {
  return list === '3' ? ['3', '3P'] : [list];
}

/**
 * 在途过渡段匹配：税段属于该过渡的清单（含 List 3 部分税目）且申报日落在入境窗口内。
 * 出口日期的三分支判定（10% / 维持上调 / 未提供提示）在引擎层完成。
 */
export function china301TransitionFor(
  table: China301FullTable,
  segmentList: China301ListTag | undefined,
  entryDate: ISODate,
): China301Transition | undefined {
  if (segmentList === undefined) return undefined;
  return (table.transitions ?? []).find(
    (tr) =>
      china301ExemptTags(tr.list).includes(segmentList) &&
      tr.entryFrom <= entryDate &&
      entryDate <= tr.entryTo,
  );
}
