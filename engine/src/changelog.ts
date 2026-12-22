/**
 * 关税雷达 changelog 数据加载器（data/changelog.json）。
 * 每条记录 = 变更日期、影响层、摘要、受影响 HTS、新旧值、官方来源；
 * 由数据管道自动起草、人工确认后发布——本文件即「已发布」的数据面。
 */
import changelogJson from '../data/changelog.json';
import { SourceRef } from './types';

export type ChangelogLayer = 'global301' | 'china301' | 'section232' | 'section338' | 'fees' | 'ieepa' | 'mfn';
export type ChangelogStatus = 'published' | 'upcoming' | 'historical';

export interface ChangelogChange {
  label: string;
  labelEn: string;
  oldValue: string;
  oldValueEn: string;
  newValue: string;
  newValueEn: string;
}

export interface ChangelogEntry {
  id: string;
  /** 记录日期：已生效条目 = 发布日；upcoming 条目按约定即生效日（例外见 effectiveDate） */
  date: string;
  /**
   * 显式生效日（YYYY-MM-DD）。约定 upcoming 条目的 `date` 即生效日；当条目按「发布日-FR 文号」命名
   * （`date` 为发布日）而生效日另有其日时必须填写——否则展示层的倒计时与到期翻转都无从判定生效日。
   */
  effectiveDate?: string;
  layer: ChangelogLayer;
  status: ChangelogStatus;
  title: string;
  titleEn: string;
  summary: string;
  summaryEn: string;
  affectedHts: string;
  /** 受影响范围英文展示 */
  affectedHtsEn: string;
  affectedCount: number | null;
  changes: ChangelogChange[];
  sources: SourceRef[];
}

const raw = changelogJson as unknown as { version: string; entries: ChangelogEntry[] };

export const changelogVersion = raw.version;
export const changelogEntries: ChangelogEntry[] = [...raw.entries].sort((a, b) =>
  b.date.localeCompare(a.date),
);

export function findChangelogEntry(id: string): ChangelogEntry | undefined {
  return changelogEntries.find((e) => e.id === id);
}

const DAY_MS = 86_400_000;

/** upcoming 条目的生效日：显式 effectiveDate 优先，缺省按约定取 date。 */
export function effectiveDateOf(entry: Pick<ChangelogEntry, 'date' | 'effectiveDate'>): string {
  return entry.effectiveDate ?? entry.date;
}

/**
 * upcoming 条目距生效的天数（向上取整，生效当日为 0）。
 * 返回 null = 不应展示倒计时：非 upcoming 条目、日期无法解析，或生效日已过却仍是 upcoming
 * （展示层漏翻转风险）——宁可少一块，也不渲染「今日生效」这类假断言。
 */
export function daysToEffective(
  entry: Pick<ChangelogEntry, 'date' | 'status' | 'effectiveDate'>,
  today: string,
): number | null {
  if (entry.status !== 'upcoming') return null;
  const ms = Date.parse(effectiveDateOf(entry)) - Date.parse(today);
  if (!Number.isFinite(ms)) return null;
  const days = Math.ceil(ms / DAY_MS);
  return days < 0 ? null : days;
}
