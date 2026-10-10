/**
 * 退税资格与期限内核。
 *
 * 纪律（§三/§五 硬性验收）：
 * - 期限参数全部来自 data/refund-channels.json（官方页/法条原文核实，版本化），代码零硬编码
 * - 纯函数：asOf 显式传入、不读时钟——同输入同输出
 * - 估算一律给置信区间不给单点（§三.2），区间参数 estimateBandPct 数据化
 */
import refundChannelsJson from '../data/refund-channels.json';
import { DutyLayerKind, ISODate, RulesetSnapshot, SourceRef, UiLocale } from './types';
import { roundMoney } from './engine';

// ---------------------------------------------------------------------------
// 数据面（data/refund-channels.json）
// ---------------------------------------------------------------------------

export type RefundChannelId = 'cape' | 'protest' | 'drawback' | 'psc';

export type RefundWindow =
  | { kind: 'reliquidation'; liquidatedWithinDays: number; reliquidateByDays: number; refundIssuanceDays: [number, number] }
  | { kind: 'days_from_liquidation'; days: number }
  | { kind: 'years_from_import'; years: number };

export interface RefundChannel {
  id: RefundChannelId;
  name: string;
  nameEn: string;
  legalBasis: string;
  source: SourceRef;
  appliesTo: { layerKinds: DutyLayerKind[]; chapter99: string[] };
  window: RefundWindow;
  filing?: { who: string; how: string; lockout: string };
  phase2?: { scope: string; advisory: string };
  notes: { zh: string; en: string };
}

interface RefundTableRaw {
  version: string;
  asOf: ISODate;
  meta: {
    baseline: string;
    quality: string;
    nextHardDates: string[];
    estimateBandPct: number;
    estimateBandNote: string;
    closingSoonDays: number;
  };
  channels: RefundChannel[];
}

const raw = refundChannelsJson as unknown as RefundTableRaw;

export const refundTableVersion = raw.version;
export const refundTableAsOf = raw.asOf;
export const refundChannels: RefundChannel[] = raw.channels;
export const refundMeta = raw.meta;

export function findRefundChannel(id: RefundChannelId): RefundChannel {
  const c = refundChannels.find((ch) => ch.id === id);
  if (!c) throw new Error(`refund-channels.json 缺少通道 ${id}`);
  return c;
}

// ---------------------------------------------------------------------------
// 期限评估（三通道 + PSC 提示；输入为单一条目粒度）
// ---------------------------------------------------------------------------

/** 通道状态：open 可申报 / closing_soon 临期 / action_first 先办前置动作 / pending 期限未起算 / expired 已关闭 */
export type RefundChannelStatus = 'open' | 'closing_soon' | 'action_first' | 'pending' | 'expired';

export interface ChannelAssessment {
  channelId: RefundChannelId;
  status: RefundChannelStatus;
  /** 截止日（pending 之外必有；action_first 时为更紧迫的前置动作截止） */
  deadline?: ISODate;
  /** 距截止剩余天数（按 asOf；expired 时为负数 = 已过期天数） */
  daysLeft?: number;
  note: string;
  noteEn: string;
}

export interface RefundChannelInput {
  /** 进口/申报日 */
  entryDate: ISODate;
  liquidated?: boolean;
  /** 结算日（liquidated 时必填，≥ entryDate） */
  liquidationDate?: ISODate;
  /** Phase 2：reconciliation entry（type 09）的申报截止日；无 recon 标记则不填 */
  reconDeadline?: ISODate;
}

/** 引擎错误（镜像 CalcError 模式：UI 映射为内联提示，不清空已填内容） */
export class RefundInputError extends Error {
  code: 'INVALID_DATE' | 'INVALID_VALUE' | 'INVALID_RATE' | 'LIQUIDATION_BEFORE_ENTRY';
  constructor(code: RefundInputError['code'], message: string) {
    super(message);
    this.name = 'RefundInputError';
    this.code = code;
  }
}

// --- 日期算术（UTC，ISO 串入出；与 engine.ts addDays 同口径） ---

function toUtc(iso: ISODate): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) {
    throw new RefundInputError('INVALID_DATE', `日期格式须为 YYYY-MM-DD：${iso}`);
  }
  const d = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || iso !== d.toISOString().slice(0, 10)) {
    throw new RefundInputError('INVALID_DATE', `日期不存在或格式非法：${iso}`);
  }
  return d;
}

function addDays(iso: ISODate, days: number): ISODate {
  const d = toUtc(iso);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** 加整年（2 月 29 日 → 平年折 2 月 28 日） */
export function addYears(iso: ISODate, years: number): ISODate {
  const d = toUtc(iso);
  const y = d.getUTCFullYear() + years;
  const m = d.getUTCMonth();
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(d.getUTCDate(), lastDay));
  d.setUTCFullYear(y);
  return d.toISOString().slice(0, 10);
}

/** to - from，整日差（同刻度 UTC 零点，无 DST 漂移） */
export function diffDays(from: ISODate, to: ISODate): number {
  return Math.round((toUtc(to).getTime() - toUtc(from).getTime()) / 86_400_000);
}

const CLOSING_SOON_DAYS = refundMeta.closingSoonDays;

function statusForDeadline(deadline: ISODate, asOf: ISODate): { status: 'open' | 'closing_soon' | 'expired'; daysLeft: number } {
  const daysLeft = diffDays(asOf, deadline);
  if (daysLeft < 0) return { status: 'expired', daysLeft };
  if (daysLeft <= CLOSING_SOON_DAYS) return { status: 'closing_soon', daysLeft };
  return { status: 'open', daysLeft };
}

/**
 * 单条目 × 四通道期限评估。排序：临期紧迫者优先（daysLeft 升序），无期限次之，已关闭最后。
 * 纯函数：asOf 显式传入。
 */
export function assessRefundChannels(input: RefundChannelInput, asOf: ISODate): ChannelAssessment[] {
  toUtc(input.entryDate); // 格式前置校验
  if (input.liquidated) {
    if (!input.liquidationDate) {
      throw new RefundInputError('INVALID_DATE', '已结算条目必须提供结算日 liquidationDate');
    }
    if (diffDays(input.entryDate, input.liquidationDate) < 0) {
      throw new RefundInputError('LIQUIDATION_BEFORE_ENTRY', '结算日早于进口日');
    }
  }
  const out: ChannelAssessment[] = [];

  for (const ch of refundChannels) {
    if (ch.window.kind === 'reliquidation') {
      // CAPE：未结算条目为 Phase 1 常态入口；已结算条目限结算后 80 天内申报（CBP 第 90 天前重结算）
      if (!input.liquidated) {
        out.push({
          channelId: ch.id,
          status: 'open',
          note: '条目未结算：Phase 1 常态入口，CBP 受理后即可申报 CAPE Declaration（无固定截止）。',
          noteEn: 'Entry unliquidated: routine Phase 1 eligibility — a CAPE Declaration may be filed now (no fixed deadline).',
        });
        continue;
      }
      const liq = input.liquidationDate!;
      const deadline = addDays(liq, ch.window.liquidatedWithinDays);
      const { status, daysLeft } = statusForDeadline(deadline, asOf);
      if (status === 'expired') {
        out.push({
          channelId: ch.id,
          status: 'expired',
          deadline,
          daysLeft,
          note: `已结算超过 ${ch.window.liquidatedWithinDays} 天（截止 ${deadline}），CBP 自愿重结算授权（19 U.S.C. § 1501 第 90 天线）已用尽，CAPE Phase 1 关闭。`,
          noteEn: `Liquidated more than ${ch.window.liquidatedWithinDays} days ago (deadline ${deadline}); CBP's voluntary reliquidation authority (19 U.S.C. § 1501, day-90 line) is exhausted — CAPE Phase 1 closed.`,
        });
        continue;
      }
      // Phase 2 前置：recon 截止不足 30 天 → 先报 recon 再 CAPE（CBP 官方指引）
      if (input.reconDeadline && diffDays(asOf, input.reconDeadline) < 30 && diffDays(asOf, input.reconDeadline) >= 0) {
        out.push({
          channelId: ch.id,
          status: 'action_first',
          deadline: input.reconDeadline,
          daysLeft: diffDays(asOf, input.reconDeadline),
          note: `reconciliation entry（type 09）截止 ${input.reconDeadline}，不足 30 天：先报 recon（不含加征 IEEPA 税），再报 CAPE。CAPE 本身须在结算后 ${ch.window.liquidatedWithinDays} 天内（${deadline} 前）申报。`,
          noteEn: `Reconciliation entry (type 09) due ${input.reconDeadline}, under 30 days out: file the recon first (without the increased IEEPA duties), then CAPE. CAPE itself must be filed within ${ch.window.liquidatedWithinDays} days of liquidation (by ${deadline}).`,
        });
        continue;
      }
      out.push({
        channelId: ch.id,
        status,
        deadline,
        daysLeft,
        note: `CAPE 申报截止 ${deadline}（结算日 ${liq} + ${ch.window.liquidatedWithinDays} 天；CBP 于第 ${ch.window.reliquidateByDays} 天前重结算），受理后约 ${ch.window.refundIssuanceDays[0]}–${ch.window.refundIssuanceDays[1]} 天 ACH 到账。`,
        noteEn: `CAPE filing deadline ${deadline} (liquidation ${liq} + ${ch.window.liquidatedWithinDays} days; CBP reliquidates by day ${ch.window.reliquidateByDays}); refunds generally issued ${ch.window.refundIssuanceDays[0]}–${ch.window.refundIssuanceDays[1]} days after acceptance via ACH.`,
      });
      continue;
    }

    if (ch.window.kind === 'days_from_liquidation') {
      if (!input.liquidated) {
        out.push({
          channelId: ch.id,
          status: 'pending',
          note: `期限未起算：自结算日起 ${ch.window.days} 天（${ch.legalBasis}）。`,
          noteEn: `Clock not started: ${ch.window.days} days from liquidation (${ch.source.title.split(' — ')[0]}).`,
        });
        continue;
      }
      const deadline = addDays(input.liquidationDate!, ch.window.days);
      const { status, daysLeft } = statusForDeadline(deadline, asOf);
      out.push({
        channelId: ch.id,
        status,
        deadline,
        daysLeft,
        note:
          status === 'expired'
            ? `结算日 ${input.liquidationDate!} + ${ch.window.days} 天 = ${deadline}，已过期，通道关闭。`
            : `截止 ${deadline}（结算日 ${input.liquidationDate!} + ${ch.window.days} 天）。`,
        noteEn:
          status === 'expired'
            ? `Liquidation ${input.liquidationDate!} + ${ch.window.days} days = ${deadline}: expired, channel closed.`
            : `Deadline ${deadline} (liquidation ${input.liquidationDate!} + ${ch.window.days} days).`,
      });
      continue;
    }

    // years_from_import
    const deadline = addYears(input.entryDate, ch.window.years);
    const { status, daysLeft } = statusForDeadline(deadline, asOf);
    out.push({
      channelId: ch.id,
      status,
      deadline,
      daysLeft,
      note:
        status === 'expired'
          ? `进口日 ${input.entryDate} + ${ch.window.years} 年 = ${deadline}，已过期（19 U.S.C. § 1313(j) 延长须单独申请）。`
          : `截止 ${deadline}（进口日 ${input.entryDate} + ${ch.window.years} 年）。`,
      noteEn:
        status === 'expired'
          ? `Import ${input.entryDate} + ${ch.window.years} years = ${deadline}: expired (19 U.S.C. § 1313(j) extensions are discretionary).`
          : `Deadline ${deadline} (import ${input.entryDate} + ${ch.window.years} years).`,
    });
  }

  const rank = (a: ChannelAssessment): number =>
    a.status === 'expired' ? 2 : a.daysLeft === undefined ? 1 : 0;
  return out.sort((a, b) => rank(a) - rank(b) || (a.daysLeft ?? Infinity) - (b.daysLeft ?? Infinity));
}

// ---------------------------------------------------------------------------
// IEEPA 即时估算器（M0 免费引流层：资格三问 → 区间 → lead）
// ---------------------------------------------------------------------------

export interface IeepaEstimatorInput {
  entryDate: ISODate;
  /** 条目货值（USD，>0） */
  value: number;
  /** 已缴 IEEPA 从价税率（%）；缺省取规则表命中层的 rate */
  ratePaid?: number;
  /** 已缴 IEEPA 税额（USD）；填写则优先于 value × rate */
  dutyPaid?: number;
  liquidated?: boolean;
  liquidationDate?: ISODate;
  /** Phase 2：recon（type 09）截止日（选填） */
  reconDeadline?: ISODate;
}

export interface IeepaEstimateResult {
  /** 进口日落在 IEEPA 征收期内（规则表 ieepaHistorical 命中） */
  eligible: boolean;
  /** 命中的历史层 id */
  layerId?: string;
  /** 实际用于估算的从价税率（%） */
  rateApplied?: number;
  /** 计算基额（dutyPaid ?? value × rate/100） */
  baseAmount: number;
  /** 置信区间（±estimateBandPct，上限不含利息） */
  estimateLow: number;
  estimateHigh: number;
  bandPct: number;
  channels: ChannelAssessment[];
  asOf: ISODate;
  rulesetVersion: string;
  refundTableVersion: string;
}

/**
 * M0 免费层估算：IEEPA 历史层（ruleset-seed.ieepaHistorical，scope=all 记录）× 期限通道。
 * 层与区间参数全部来自版本化数据；不命中返回 eligible=false（不编造数字）。
 */
export function estimateIeepaRefund(
  snapshot: RulesetSnapshot,
  input: IeepaEstimatorInput,
  asOf: ISODate = snapshot.asOf > refundTableAsOf ? snapshot.asOf : refundTableAsOf,
): IeepaEstimateResult {
  toUtc(input.entryDate);
  if (input.entryDate > asOf) {
    throw new RefundInputError('INVALID_DATE', `进口日期不能晚于数据截至日 ${asOf}`);
  }
  if (!Number.isFinite(input.value) || input.value <= 0) {
    throw new RefundInputError('INVALID_VALUE', '货值必须为正数');
  }
  if (input.dutyPaid !== undefined && (!Number.isFinite(input.dutyPaid) || input.dutyPaid < 0)) {
    throw new RefundInputError('INVALID_VALUE', '已缴税额不能为负');
  }
  if (input.ratePaid !== undefined && (!Number.isFinite(input.ratePaid) || input.ratePaid <= 0 || input.ratePaid > 100)) {
    throw new RefundInputError('INVALID_RATE', '税率须在 (0, 100] 区间');
  }

  // 命中判定：scope=all 的历史层按生效区间匹配（估算器不问 HTS，chapter 级 scope 不参与）
  const hit = snapshot.ieepaHistorical.find(
    (r) =>
      r.htsScope.kind === 'all' &&
      input.entryDate >= r.effectiveFrom &&
      (r.effectiveTo === undefined || input.entryDate <= r.effectiveTo),
  );

  const base: IeepaEstimateResult = {
    eligible: Boolean(hit),
    baseAmount: 0,
    estimateLow: 0,
    estimateHigh: 0,
    bandPct: refundMeta.estimateBandPct,
    channels: [],
    asOf,
    rulesetVersion: snapshot.version,
    refundTableVersion: refundTableVersion,
  };
  if (!hit) return base;

  const rateApplied = input.ratePaid ?? hit.rate;
  const baseAmount = input.dutyPaid ?? (input.value * rateApplied) / 100;
  const low = roundMoney(baseAmount * (1 - refundMeta.estimateBandPct / 100));
  const high = roundMoney(baseAmount * (1 + refundMeta.estimateBandPct / 100));

  return {
    ...base,
    layerId: hit.id,
    rateApplied,
    baseAmount: roundMoney(baseAmount),
    estimateLow: low,
    estimateHigh: high,
    channels: assessRefundChannels(
      {
        entryDate: input.entryDate,
        liquidated: input.liquidated,
        liquidationDate: input.liquidationDate,
        reconDeadline: input.reconDeadline,
      },
      asOf,
    ),
  };
}

/** UI 展示语言选择（与 engineLocale 口径一致：仅 zh/en 双语） */
export function refundNote(assessment: ChannelAssessment, locale: UiLocale): string {
  return locale === 'en' ? assessment.noteEn : assessment.note;
}
