import type { China301FullTable } from './china301';

/**
 * 引擎类型定义。
 *
 * 设计原则：
 * - 规则以「版本化规则快照」驱动，任何税率不得硬编码在业务代码里
 * - 双时态：每条规则带生效区间（effective_from / effective_to），按申报日期取值
 * - 每层可溯源：legalBasis + source（官方 URL）+ 状态徽章字段
 */

/** ISO 日期（YYYY-MM-DD） */
export type ISODate = string;

/** 运输方式 */
export type TransportMode = 'sea' | 'air' | 'express' | 'postal';

/** 报关类型：正式（MPF ad valorem）vs 非正式（邮政 ≤$2,500 ET11 固定规费档） */
export type EntryType = 'formal' | 'informal';

/** 层/规则状态徽章 */
export type LegalStatus = 'active' | 'upcoming' | 'historical' | 'litigation';

/** 叠加层类型 */
export type DutyLayerKind = 'mfn' | 'china301' | 'global301' | 'section232' | 'section338' | 'ieepa';

/** 官方来源引用（每个税率行必须可追溯到官方 URL） */
export interface SourceRef {
  title: string;
  url: string;
}

/** 基础税率（MFN，Column 1）条目 */
export interface MfnEntry {
  /** 8 位 HTS 编码（无点） */
  hts8: string;
  description: string;
  descriptionZh?: string;
  /** USITC general 列原文（原文存档，运行时解析） */
  general: string;
  keywordsZh?: string[];
  /** true = Phase 1 逐码核定前的示意数据 */
  sample?: boolean;
}

/** 对华 301 清单记录（List 1–4A + 复审加成，复审加成已折算进 rate） */
export interface China301Record extends LayerMeta {
  hts8: string;
  list: '1' | '2' | '3' | '4A' | 'review';
  /** 从价税率（%），复审加成已合并 */
  rate: number;
  sample?: boolean;
}

/** 对华产品排除（按 8 位码命中、窗口期内该层为 0；仅收整码被排除的行） */
export interface China301Exclusion {
  id: string;
  /** 8 位 HTS 前缀匹配 */
  hts8: string;
  validTo: ISODate;
  source: SourceRef;
}

/**
 * 对华产品排除计划整体（非逐码规则）：现行 178 项排除均为 10 位码级（HTSUS note 20，heading 9903.88.69/.70），
 * 引擎按 8 位码匹配无法逐项建模，故只记录计划窗口供展示；逐码豁免仍走 China301Exclusion。
 */
export interface China301ExclusionsProgram {
  count: number;
  validTo: ISODate;
  source: SourceRef;
}

/** 全球 301 计划分档记录（07 §1.2.2） */
export interface Global301Tier extends LayerMeta {
  country: string;
  /** 档位税率（%）：10 / 12.5 */
  rate: number;
  /**
   * 封顶规则：MFN + 全球 301 合计不超过该值（EU/台湾 ≤10%、日韩瑞士 ≤12.5%）。
   * 命中封顶时全球 301 实际税率 = min(rate, max(0, cap - MFN 从价税率))。
   */
  capCombinedWithMfn?: number;
  /** true = 档位/封顶数字尚未经 FR 原文核实（07 §1.5） */
  unverified?: boolean;
  /** 该经济体的 HTSUS 第 99 章税号（FR 2026-15181 U.S. note 52 明文提及者才填；未填则落在 9903.05.20–9903.05.84 区间） */
  chapter99?: string;
}

/**
 * 全球 301 豁免（FR 2026-15181 U.S. note 52 (b)–(e)、(j)）：
 * 不带 country 的条目对全部 60 经济体生效（9903.05.86/.87/.88/.89）；带 country 的只豁免该经济体税号下的货物（9903.05.96–9903.06.21）。
 */
export interface Global301Exclusion {
  id: string;
  /** 8 位 HTS 前缀匹配 */
  hts8Prefix: string;
  /** 仅对该原产国生效（ISO alpha-2；EU 成员填 'EU'） */
  country?: string;
  note: string;
  source?: SourceRef;
}

/** 全球 301 计划整体（非单条规则） */
export interface Global301Program {
  effectiveFrom: ISODate;
  litigation?: { case: string; url: string };
  source: SourceRef;
  tiers: Global301Tier[];
  exclusions: Global301Exclusion[];
}

/** Section 232 行业税记录 */
export interface Section232Record extends LayerMeta {
  scope:
    | { kind: 'chapter'; values: string[] }
    | { kind: 'htsPrefix'; values: string[] }
    | { kind: 'htsList'; values: string[] };
  /** 从价税率（%） */
  rate: number;
  /** 互斥组：同组记录只取税率最高者（如金属组、汽车组） */
  group?: string;
  /** 金属衍生品：MVP 只提示不强算 */
  metalContentRule?: boolean;
  /** true = HTS 范围边界未核实（章节级示意） */
  unverifiedScope?: boolean;
}

/**
 * Section 338（Tariff Act 1930 §338, 19 U.S.C. 1338）国别附加税记录：
 * 按原产国 + HTS 范围命中，与其它各层同税基相加；232 覆盖品不适用（Proclamations 11046/11047/11048 §(2)）。
 */
export interface Section338Record extends LayerMeta {
  country: string;
  scope:
    | { kind: 'chapter'; values: string[] }
    | { kind: 'htsPrefix'; values: string[] }
    | { kind: 'htsList'; values: string[] };
  /** 从价税率（%），法定上限 50 */
  rate: number;
  /** true = HTS 范围为部门级示意（公告 Annex II 为图片附件，尚未逐码录入） */
  unverifiedScope?: boolean;
}

/** MPF/HMF/规费财年配置表（每财年 10.1 自动轮换） */
export interface FeeSchedule {
  fiscalYear: number;
  validFrom: ISODate;
  validTo?: ISODate;
  /** MPF 从价费率（%，如 0.3464） */
  mpfRate: number;
  mpfMin: number;
  mpfMax: number;
  /** 手工申报附加（$） */
  manualSurcharge: number;
  /** HMF 从价费率（%，仅海运） */
  hmfRate: number;
  /** 非正式报关（邮政 ≤$2,500）ET11 固定规费档（档位边界 Phase 1 核实后定案） */
  informalTiers: { maxValue: number; fee: number }[];
  informalTiersVerified: boolean;
  source: SourceRef;
  /** true = 数字经二手转述未核 FR 原文（07 §1.5） */
  unverified?: boolean;
}

/** AD/CVD 活跃案件（只提示不算税） */
export interface AdCvdCase {
  hts8: string;
  caseNumber: string;
  country: string;
  status: string;
  url: string;
}

/** IEEPA 历史层（2026-02-24 终止，仅存档供历史回算与退税估算，07 §1.1） */
export interface IeepaRecord extends LayerMeta {
  htsScope: { kind: 'all' | 'chapter'; values: string[] };
  rate: number;
  /** Chapter 99 锚（9903.01/9903.02 = 可退，07 §1.4 提示 4） */
  chapter99: string;
  refundable: boolean;
}

/** 层元数据（法律依据 + 来源 + 生效区间） */
export interface LayerMeta {
  id: string;
  name: string;
  nameEn: string;
  legalBasis: string;
  source: SourceRef;
  effectiveFrom: ISODate;
  effectiveTo?: ISODate;
}

/** 计算口径：US_FULL = 美国全口径叠加引擎；INTL_SIMPLIFIED = 非美国目的地简算口径（VAT/GST + 免税额度） */
export type CalcRegime = 'US_FULL' | 'INTL_SIMPLIFIED';

/** 目的地配置（data/destinations.json；简算口径数据） */
export interface DestinationConfig {
  code: string;
  name: string;
  nameEn: string;
  /** EU 成员共享关税同盟与增值税框架 */
  region: 'EU' | null;
  /** true = 简算口径：仅覆盖 VAT/GST 与 de minimis，关税以当地官方税则为准 */
  simplified: boolean;
  currency: string;
  /** 当地货币兑 1 USD 的参考汇率（de minimis 与展示换算用；fxAsOf 标注） */
  fxPerUsd: number;
  /** 进口增值税/GST 标准税率（%）；US 为 null */
  vatRate: number | null;
  vatName: string | null;
  vatNameEn: string | null;
  /** 关税免税额度（当地货币） */
  dutyDeMinimis: number | null;
  /** 税费免税额度（当地货币） */
  vatDeMinimis: number | null;
  deMinimisNote: string | null;
  deMinimisNoteEn: string | null;
  tariffSource: SourceRef;
}

/** 版本化规则快照（JSON 存储于 data/，ruleset_version 随每次计算输出） */
export interface RulesetSnapshot {
  /** 语义化版本 vX.Y.Z，任何规则变更 +1 */
  version: string;
  /** 数据截至日（全站「数据截至」徽章的来源） */
  asOf: ISODate;
  /** 快照元信息（基线出处、质量状态、最近硬节点；供 UI 展示） */
  meta: {
    baseline: string;
    quality: string;
    nextHardDates: string[];
    /** 对华产品排除计划窗口（v0.3.5 起排除期截止日由这里提供，不再借逐码排除行承载） */
    china301ExclusionsProgram?: China301ExclusionsProgram;
  };
  mfn: MfnEntry[];
  china301: China301Record[];
  china301Exclusions: China301Exclusion[];
  global301: Global301Program;
  section232: Section232Record[];
  /** Section 338 国别附加税（2026-08-22 起加拿大汽车/乳制品/酒类 50%，Proclamations 11046–11048） */
  section338: Section338Record[];
  fees: FeeSchedule[];
  adcvd: AdCvdCase[];
  ieepaHistorical: IeepaRecord[];
  /** 数据质量备注（07 §1.5 未核实项清单，供 UI 与审计展示） */
  unverifiedNotes: string[];
}

// ---------------------------------------------------------------------------
// 计算输入 / 输出
// ---------------------------------------------------------------------------

/** 结果展示文案语言（zh 默认；影响 rateLabel/note/warning/error 等展示字符串） */
export type UiLocale = 'zh' | 'en';

/** 试算输入 */
export interface CalcInput {
  /** 申报价值 V（USD，>0） */
  value: number;
  /** HTS 码（8/10 位，含点/空格自动归一化；必须命中本地 HTS 库） */
  hts: string;
  /** 原产国（ISO 3166-1 alpha-2） */
  originCountry: string;
  /** 进口国/目的地（默认 US；非 US 走简算口径） */
  destCountry?: string;
  /** 申报日期（双时态引擎入口，≤ 快照 asOf + 90 天） */
  entryDate: ISODate;
  /** 出口日期（可选，仅用于对华 301 List 3 在途过渡判定：2019-05-10 前出口且 2019-05-10–06-14 入境的
   *  货物按上调前 10% 计征；不提供时窗口内维持现行税率并输出提示，见表 transitions 字段） */
  exportDate?: ISODate;
  mode: TransportMode;
  /** 净重 kg：基税率含从量项时必填 */
  weightKg?: number;
  /** 国际运费（计入落地成本，不计税基，FOB 假设） */
  freight?: number;
  /** 每件数量（>0 整数） */
  units: number;
  /** 目标毛利率 0–0.9，填写后输出倒推售价 */
  targetMargin?: number;
  /** 手工申报（MPF +$4.03） */
  manualEntry?: boolean;
  /** 服务端 HTS 库条目（/api/hts/search 从 D1 全量库取得后由 UI 注入）：
   *  本地种子未命中时使用，hts8 必须与 hts 归一化结果一致、general 非空 */
  mfnEntry?: MfnEntry;
  /** 结果展示文案语言（默认 zh；name/nameEn 结构化字段不受影响，UI 自行选择） */
  locale?: UiLocale;
  /** 对华 301 全量清单表（engine/data/china301-full.json，四张清单 + 四年复审逐码，约 250 KB，
   *  不随种子下发）：由调用方加载后注入。注入后对华 301 层一律以全量表为准（含 10 位统计号
   *  例外行与现行排除项）；未注入时退回种子内的高频子集（snapshot.china301） */
  china301Table?: China301FullTable;
}

/** 单个税费层的结果行 */
export interface DutyLayer {
  kind: DutyLayerKind;
  id: string;
  name: string;
  nameEn: string;
  /** 展示用税率标签（如 "16.5%" / "9% + 0.5¢/kg" / "豁免"） */
  rateLabel: string;
  /** 税额（$，引擎内部浮点不舍入，展示层负责四舍五入 0.01 half-up） */
  amount: number;
  /** false = 复杂税目/缺净重，金额不可自动计算 */
  amountKnown: boolean;
  effectiveFrom: ISODate;
  effectiveTo?: ISODate;
  status: LegalStatus;
  legalBasis: string;
  source: SourceRef;
  /** Chapter 99 锚（如 9903.88） */
  chapter99?: string;
  /** 豁免/降级/封顶等说明 */
  note?: string;
}

/** 规费行（MPF/HMF/固定规费；费用不是税） */
export interface FeeLine {
  id: 'mpf' | 'hmf' | 'informal_fee';
  name: string;
  nameEn: string;
  rateLabel: string;
  amount: number;
  basis: string;
  note?: string;
}

/** AD/CVD 提示（条件出现） */
export interface AdCvdFlag {
  cases: AdCvdCase[];
  message: string;
}

/** 计算结果 */
export interface CalcResult {
  entryType: EntryType;
  /** 进口国/目的地代码 */
  destCountry: string;
  /** 计算口径：美国全口径 / 非美简算 */
  regime: CalcRegime;
  layers: DutyLayer[];
  fees: FeeLine[];
  adCvd: AdCvdFlag | null;
  totalDuty: number;
  landedTotal: number;
  perUnit: number;
  /** 目标毛利倒推售价（未填毛利率时为 null；不含销售渠道费用） */
  suggestedPrice: number | null;
  /** 税负率 = 税费/货值（%） */
  effectiveTaxRate: number;
  rulesetVersion: string;
  asOf: ISODate;
  warnings: string[];
}

/** 引擎错误（UI 映射为内联提示，绝不清空用户已填内容） */
export class CalcError extends Error {
  code:
    | 'INVALID_VALUE'
    | 'INVALID_HTS'
    | 'HTS_NOT_FOUND'
    | 'MISSING_WEIGHT'
    | 'INVALID_UNITS'
    | 'INVALID_DATE'
    | 'INVALID_MARGIN'
    | 'INVALID_WEIGHT'
    | 'SAME_COUNTRY'
    | 'UNSUPPORTED_DEST'
    | 'NO_FEE_SCHEDULE';

  constructor(code: CalcError['code'], message: string) {
    super(message);
    this.name = 'CalcError';
    this.code = code;
  }
}
