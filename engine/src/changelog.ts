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
  date: string;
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
