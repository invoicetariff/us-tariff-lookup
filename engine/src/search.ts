/**
 * HTS 搜索：编码前缀匹配 + 英文描述 LIKE + 中文关键词库；多词按空白分词 AND（对齐 Go 版）。
 * 纯映射非 AI；Phase 1 内置约 500 条高频品类中英对照（当前为种子示意库）。
 */
import { MfnEntry, RulesetSnapshot } from './types';
import { normalizeHts } from './engine';

export interface HtsSearchHit {
  entry: MfnEntry;
  /** 命中方式：code=编码前缀 / en=英文描述 / zh=中文关键词 */
  matchedBy: 'code' | 'en' | 'zh';
}

export function searchHts(snapshot: RulesetSnapshot, query: string, limit = 20): HtsSearchHit[] {
  const q = query.trim();
  if (q === '') return [];

  // 多词查询按空白分词后 AND 语义（与 Go 版同口径）：每个词都命中才保留该行；
  // 单词时退化为整段 includes，行为与原实现完全一致
  const wordsLower = q.split(/\s+/).filter((w) => w !== '').map((w) => w.toLowerCase());
  const digits = q.replace(/\D/g, '');

  const hits: HtsSearchHit[] = [];
  for (const entry of snapshot.mfn) {
    if (digits.length >= 2 && (entry.hts8.startsWith(digits) || digits.startsWith(entry.hts8.slice(0, digits.length)))) {
      hits.push({ entry, matchedBy: 'code' });
      continue;
    }
    const descLower = entry.description.toLowerCase();
    if (wordsLower.every((w) => descLower.includes(w))) {
      hits.push({ entry, matchedBy: 'en' });
      continue;
    }
    if (
      entry.keywordsZh?.length &&
      wordsLower.every((w) =>
        entry.keywordsZh!.some((k) => {
          const kLower = k.toLowerCase();
          return kLower.includes(w) || w.includes(kLower);
        }),
      )
    ) {
      hits.push({ entry, matchedBy: 'zh' });
    }
  }

  // 编码命中优先，其余按编码排序保持稳定输出
  const rank = { code: 0, en: 1, zh: 2 } as const;
  return hits.sort((a, b) => rank[a.matchedBy] - rank[b.matchedBy] || a.entry.hts8.localeCompare(b.entry.hts8)).slice(0, limit);
}

/** 归一化并校验用户输入的 HTS（供 UI 在选码前快速反馈） */
export function tryNormalizeHts(hts: string): string | null {
  try {
    return normalizeHts(hts);
  } catch {
    return null;
  }
}
