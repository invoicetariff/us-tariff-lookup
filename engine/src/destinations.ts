/**
 * 目的地配置加载器（data/destinations.json）。
 * 简算口径数据（进口 VAT/GST、de minimis、参考汇率）——税率数据不入业务代码。
 */
import destinationsJson from '../data/destinations.json';
import { CalcError, DestinationConfig } from './types';

const raw = destinationsJson as unknown as {
  version: string;
  asOf: string;
  fxAsOf: string;
  fxSource: { title: string; url: string };
  destinations: DestinationConfig[];
};

export const destinationsVersion = raw.version;
export const destinationsAsOf = raw.asOf;
export const fxAsOf = raw.fxAsOf;
export const fxSource = raw.fxSource;

export const destinations: DestinationConfig[] = raw.destinations;

const byCode = new Map(destinations.map((d) => [d.code, d]));

/** 按代码取目的地配置；未知代码抛 UNSUPPORTED_DEST（message 跟随 locale） */
export function findDestination(code: string, locale: 'zh' | 'en' = 'zh'): DestinationConfig {
  const d = byCode.get(code.toUpperCase());
  if (!d) {
    throw new CalcError(
      'UNSUPPORTED_DEST',
      locale === 'en'
        ? `Destination "${code}" is not supported yet — the US and major trading destinations are supported.`
        : `暂不支持目的地「${code}」，当前支持美国与主要贸易目的地`,
    );
  }
  return d;
}

/**
 * EU 27 成员（ISO 3166-1 alpha-2），用于全球 301 档位 EU 匹配（FR 2026-15181 §1(a)(ii) 按「欧盟产品」整体裁定）。
 * 独立于 destinations.json（那里只列已配置简算口径的目的地，不是完整成员表）。
 */
export const EU_MEMBERS = new Set([
  'AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU', 'IE',
  'IT', 'LV', 'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE',
]);

export function isEuMember(code: string): boolean {
  return EU_MEMBERS.has(code);
}
