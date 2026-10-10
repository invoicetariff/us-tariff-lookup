/**
 * 美国进口叠加税费计算引擎。
 *
 * 关键口径（必须在 UI 文案体现）：
 * - 所有从价层都以申报价值 V 为税基相加，不层层复利
 * - MPF/HMF 是费用不是税；MPF 按每票报关一次
 * - 双时态：按申报日期取各层有效版本，支持历史回算与未来预告
 * - 引擎内部全程浮点不舍入；展示层用 roundMoney 四舍五入到 0.01（half-up）
 */
import {
  AdCvdFlag,
  CalcError,
  CalcInput,
  CalcResult,
  China301Record,
  DestinationConfig,
  DutyLayer,
  FeeLine,
  FeeSchedule,
  ISODate,
  LegalStatus,
  MfnEntry,
  RulesetSnapshot,
  Section232Record,
  Section338Record,
  UiLocale,
} from './types';
import { evaluateRate, parseRateExpression, rateLabel } from './parseRate';
import { findDestination, isEuMember } from './destinations';

// ---------------------------------------------------------------------------
// 工具函数
// ---------------------------------------------------------------------------

/** 按 locale 选文案：L(中文, English)（展示字符串与 locale 对应） */
function L(locale: UiLocale | undefined) {
  return locale === 'en'
    ? (_zh: string, en: string) => en
    : (zh: string, _en: string) => zh;
}

/** 归一化 HTS：去点/空格/连字符，仅保留数字；接受 8 或 10 位 */
export function normalizeHts(hts: string, locale: UiLocale = 'zh'): string {
  const digits = hts.replace(/\D/g, '');
  if (digits.length !== 8 && digits.length !== 10) {
    throw new CalcError(
      'INVALID_HTS',
      locale === 'en'
        ? `HTS code must be 8 or 10 digits, got "${hts}"`
        : `HTS 码必须为 8 或 10 位数字，收到「${hts}」`,
    );
  }
  return digits.length === 10 ? digits.slice(0, 8) : digits;
}

/** 规则编码是否命中输入 HTS（8 位前缀匹配） */
function htsMatches(recordCode: string, hts8: string): boolean {
  return hts8.startsWith(recordCode) || recordCode.startsWith(hts8);
}

/** 生效区间判断（闭区间） */
function inEffect(from: ISODate, to: ISODate | undefined, date: ISODate): boolean {
  return from <= date && (to === undefined || date <= to);
}

/** 展示层舍入：四舍五入到 0.01，half-up */
export function roundMoney(n: number): number {
  const scaled = n * 100;
  const eps = scaled >= 0 ? 1e-6 : -1e-6; // 对冲浮点表示误差（如 34.639999…）
  return Math.round(scaled + eps) / 100;
}

function isUsmcaCountry(country: string): boolean {
  // 简化：USMCA 合规资格由进口商主张，引擎按原产国 MX/CA 免全球 301 并加注提示
  return country === 'MX' || country === 'CA';
}

// ---------------------------------------------------------------------------
// 各层规则选取
// ---------------------------------------------------------------------------

export function findMfnEntry(snapshot: RulesetSnapshot, hts8: string): MfnEntry | undefined {
  return snapshot.mfn.find((e) => e.hts8 === hts8);
}

/**
 * 计算用 MFN 条目解析：本地种子未命中时接受 UI 注入的服务端库条目（input.mfnEntry，
 * 来自 /api/hts/search 查询 D1 全量库）。hts8 必须与输入码归一化一致且 general 非空，
 * 引擎不校验其来源——税率原文解析与叠加逻辑对种子/注入条目完全一致。
 */
function resolveMfnEntry(snapshot: RulesetSnapshot, input: CalcInput, hts8: string): MfnEntry | undefined {
  if (input.mfnEntry && input.mfnEntry.hts8 === hts8 && input.mfnEntry.general) {
    return input.mfnEntry;
  }
  return findMfnEntry(snapshot, hts8);
}

function pickChina301(snapshot: RulesetSnapshot, hts8: string, date: ISODate): China301Record[] {
  return snapshot.china301.filter(
    (r) => htsMatches(r.hts8, hts8) && inEffect(r.effectiveFrom, r.effectiveTo, date),
  );
}

function isChina301Excluded(snapshot: RulesetSnapshot, hts8: string, date: ISODate): boolean {
  return snapshot.china301Exclusions.some((x) => htsMatches(x.hts8, hts8) && date <= x.validTo);
}

function pickGlobal301Tier(snapshot: RulesetSnapshot, country: string, date: ISODate) {
  if (date < snapshot.global301.effectiveFrom) return undefined;
  // EU 成员共享欧盟档位（region='EU'），DE/FR/IT… 命中 'EU' 档
  return snapshot.global301.tiers.find(
    (t) => t.country === country || (t.country === 'EU' && isEuMember(country)),
  );
}

/** 全球 301 豁免：通用条目（无 country）对全部经济体生效；国别条目只对该原产国生效（EU 成员按 'EU' 匹配） */
function isGlobal301Excluded(snapshot: RulesetSnapshot, hts8: string, country: string): boolean {
  return snapshot.global301.exclusions.some(
    (x) =>
      hts8.startsWith(x.hts8Prefix) &&
      (x.country === undefined || x.country === country || (x.country === 'EU' && isEuMember(country))),
  );
}

/** Section 338 国别附加税：原产国 + HTS 范围 + 生效区间命中 */
function pickSection338(
  snapshot: RulesetSnapshot,
  hts8: string,
  country: string,
  date: ISODate,
): Section338Record[] {
  return snapshot.section338.filter((r) => {
    if (r.country !== country) return false;
    if (!inEffect(r.effectiveFrom, r.effectiveTo, date)) return false;
    switch (r.scope.kind) {
      case 'chapter':
        return r.scope.values.includes(hts8.slice(0, 2));
      case 'htsPrefix':
        return r.scope.values.some((p) => hts8.startsWith(p));
      case 'htsList':
        return r.scope.values.includes(hts8);
    }
  });
}

function pickSection232(snapshot: RulesetSnapshot, hts8: string, date: ISODate): Section232Record[] {
  const matched = snapshot.section232.filter((r) => {
    if (!inEffect(r.effectiveFrom, r.effectiveTo, date)) return false;
    switch (r.scope.kind) {
      case 'chapter': {
        const chapter = hts8.slice(0, 2);
        return r.scope.values.includes(chapter);
      }
      case 'htsPrefix':
        return r.scope.values.some((p) => hts8.startsWith(p));
      case 'htsList':
        return r.scope.values.includes(hts8);
    }
  });

  // non_stack_group：同组互斥，只保留税率最高者
  const byGroup = new Map<string, Section232Record>();
  const result: Section232Record[] = [];
  for (const record of matched) {
    if (!record.group) {
      result.push(record);
      continue;
    }
    const kept = byGroup.get(record.group);
    if (!kept || record.rate > kept.rate) {
      if (kept) result.splice(result.indexOf(kept), 1);
      byGroup.set(record.group, record);
      result.push(record);
    }
  }
  return result;
}

export function pickFeeSchedule(snapshot: RulesetSnapshot, date: ISODate, locale: UiLocale = 'zh'): FeeSchedule {
  const schedule = snapshot.fees.find((f) => inEffect(f.validFrom, f.validTo, date));
  if (!schedule) {
    throw new CalcError(
      'NO_FEE_SCHEDULE',
      locale === 'en'
        ? `No fee schedule covers entry date ${date}`
        : `申报日期 ${date} 无适用的规费配置表`,
    );
  }
  return schedule;
}

function pickAdCvd(snapshot: RulesetSnapshot, hts8: string, locale: UiLocale): AdCvdFlag | null {
  const cases = snapshot.adcvd.filter((c) => c.hts8 === hts8);
  if (cases.length === 0) return null;
  return {
    cases,
    message: L(locale)(
      '以下估算不含反倾销/反补贴税（AD/CVD），该税可达 100%+，请务必核查案件后使用。',
      'Estimates exclude antidumping/countervailing duties (AD/CVD), which can exceed 100% — verify the cases before use.',
    ),
  };
}

// ---------------------------------------------------------------------------
// 状态徽章
// ---------------------------------------------------------------------------

function layerStatus(
  effectiveFrom: ISODate,
  effectiveTo: ISODate | undefined,
  entryDate: ISODate,
  asOf: ISODate,
  litigation?: { case: string; url: string },
): LegalStatus {
  if (litigation) return 'litigation';
  if (effectiveFrom > asOf) return 'upcoming'; // 规则已发布、生效日在数据快照之后
  if (effectiveTo !== undefined && entryDate > effectiveTo) return 'historical';
  return 'active';
}

// ---------------------------------------------------------------------------
// 主计算入口
// ---------------------------------------------------------------------------

export function calculateLandedCost(
  snapshot: RulesetSnapshot,
  input: CalcInput,
): CalcResult {
  const loc = input.locale ?? 'zh';
  const t = L(loc);
  const dest = findDestination(input.destCountry ?? 'US', loc);
  if (dest.code === (input.originCountry ?? '').toUpperCase()) {
    throw new CalcError(
      'SAME_COUNTRY',
      t('出口国与进口国相同，不构成跨境申报，请调整后重试', 'Export and import countries are identical — not a cross-border shipment. Please adjust.'),
    );
  }
  if (dest.code !== 'US') {
    return calculateLandedCostIntl(snapshot, input, dest);
  }
  return calculateLandedCostUs(snapshot, input, dest);
}

/** 非美国目的地简算口径：仅覆盖当地 MFN 关税提示、进口 VAT/GST 与 de minimis */
function calculateLandedCostIntl(
  snapshot: RulesetSnapshot,
  input: CalcInput,
  dest: DestinationConfig,
): CalcResult {
  const loc = input.locale ?? 'zh';
  const t = L(loc);
  validateInput(snapshot, input, dest);
  const hts8 = normalizeHts(input.hts, loc);
  const warnings: string[] = [];
  const layers: DutyLayer[] = [];
  const V = input.value;
  const freight = input.freight ?? 0;
  const asOf = snapshot.asOf;
  const { entryDate } = input;

  // HTS 仍须命中本地库（保证编码合法 + 描述可展示）
  const mfnEntry = resolveMfnEntry(snapshot, input, hts8);
  if (!mfnEntry) {
    throw new CalcError(
      'HTS_NOT_FOUND',
      t(
        `HTS ${hts8} 未命中本地税则库，试试英文关键词或粘贴 8/10 位编码`,
        `HTS ${hts8} was not found in the local tariff library — try an English keyword or paste an 8/10-digit code`,
      ),
    );
  }

  const vLocal = V * dest.fxPerUsd;
  const basisNote = dest.vatRate === null
    ? ''
    : t(
      '计税基础：货值 + 国际运费（关税部分未计入，以当地海关核定为准）',
      'Basis: goods value + freight (duty not included; local customs assessment prevails)',
    );
  const deMinimisNote = loc === 'en' ? dest.deMinimisNoteEn : dest.deMinimisNote;

  // 1. 关税（当地 MFN）——简算口径不猜税率：仅给出 de minimis 判定与官方税则入口
  const dutyExempt = dest.dutyDeMinimis !== null && vLocal <= dest.dutyDeMinimis;
  layers.push({
    kind: 'mfn',
    id: `mfn:${hts8}:${dest.code}`,
    name: t(`关税（${dest.name} MFN）`, `Customs duty (${dest.nameEn} MFN)`),
    nameEn: `Customs duty (${dest.nameEn} MFN)`,
    rateLabel: dutyExempt
      ? t('免税（低于 de minimis）', 'Exempt (below de minimis)')
      : t('按当地税则', 'Per local tariff schedule'),
    amount: dutyExempt ? 0 : 0,
    amountKnown: dutyExempt,
    effectiveFrom: snapshot.asOf,
    status: layerStatus(snapshot.asOf, undefined, entryDate, asOf),
    legalBasis: `${dest.nameEn} customs tariff`,
    source: dest.tariffSource,
    note: dutyExempt
      ? t(
        `货值 ${vLocal.toFixed(0)} ${dest.currency} ≤ 免税额度 ${dest.dutyDeMinimis} ${dest.currency}`,
        `Value ${vLocal.toFixed(0)} ${dest.currency} ≤ de minimis ${dest.dutyDeMinimis} ${dest.currency}`,
      )
      : deMinimisNote ?? undefined,
  });

  // 2. 进口增值税 / GST（标准税率参考值；US 以外目的地的真实差异来源）
  if (dest.vatRate !== null) {
    const vatExempt = dest.vatDeMinimis !== null && vLocal <= dest.vatDeMinimis;
    layers.push({
      kind: 'mfn',
      id: `vat:${dest.code}`,
      name: t(`${dest.vatName}（${dest.name} ${dest.vatRate}%）`, `${dest.vatNameEn} (${dest.nameEn}, ${dest.vatRate}%)`),
      nameEn: `${dest.vatNameEn} (${dest.nameEn}, ${dest.vatRate}%)`,
      rateLabel: vatExempt ? t('豁免（低于 de minimis）', 'Exempt (below de minimis)') : `${dest.vatRate}%`,
      amount: vatExempt ? 0 : ((V + freight) * dest.vatRate) / 100,
      amountKnown: true,
      effectiveFrom: snapshot.asOf,
      status: layerStatus(snapshot.asOf, undefined, entryDate, asOf),
      legalBasis: `${dest.nameEn} import VAT/GST standard rate`,
      source: dest.tariffSource,
      note: [
        vatExempt ? deMinimisNote ?? undefined : basisNote,
        vatExempt && dest.code === 'GB'
          ? t('英国 ≤£135：VAT 在销售环节代收，不在边境征收', 'UK ≤£135: VAT is collected at the point of sale, not at the border')
          : undefined,
      ]
        .filter(Boolean)
        .join(loc === 'en' ? '; ' : '；') || undefined,
    });
  }

  // 3. 简算口径固定披露
  warnings.push(t(
    `简算口径（${dest.name}）：301/232 等美国叠加层与 MPF/HMF 规费不适用；关税以${dest.name}官方税则核定为准，本结果仅覆盖进口 VAT/GST 与免税额度。`,
    `Simplified regime (${dest.nameEn}): U.S.-only layers (301/232, MPF/HMF) do not apply. Customs duty follows the ${dest.nameEn} official tariff; only import VAT/GST and de minimis are covered.`,
  ));
  if (deMinimisNote) warnings.push(deMinimisNote);
  if (freight > 0) warnings.push(t('进口 VAT/GST 计税基础已含国际运费。', 'The import VAT/GST basis includes international freight.'));

  const totalDuty = layers.reduce((s, l) => s + (l.amountKnown ? l.amount : 0), 0);
  const landedTotal = V + freight + totalDuty;
  const perUnit = landedTotal / input.units;
  const suggestedPrice =
    input.targetMargin !== undefined ? perUnit / (1 - input.targetMargin) : null;

  return {
    entryType: 'formal',
    destCountry: dest.code,
    regime: 'INTL_SIMPLIFIED',
    layers,
    fees: [],
    adCvd: null,
    totalDuty,
    landedTotal,
    perUnit,
    suggestedPrice,
    effectiveTaxRate: (totalDuty / V) * 100,
    rulesetVersion: snapshot.version,
    asOf: snapshot.asOf,
    warnings,
  };
}

function calculateLandedCostUs(
  snapshot: RulesetSnapshot,
  input: CalcInput,
  dest: DestinationConfig,
): CalcResult {
  const loc = input.locale ?? 'zh';
  const t = L(loc);
  validateInput(snapshot, input, dest);

  const hts8 = normalizeHts(input.hts, loc);
  const warnings: string[] = [];
  const layers: DutyLayer[] = [];
  const fees: FeeLine[] = [];
  const V = input.value;
  const asOf = snapshot.asOf;
  const { entryDate, originCountry } = input;

  // 1. 双时态：按申报日期取规费配置表（各层规则表自身按区间过滤）
  const feeSchedule = pickFeeSchedule(snapshot, entryDate, loc);
  if (feeSchedule.unverified) {
    warnings.push(t(
      `申报日期命中的规费表（FY${feeSchedule.fiscalYear}）数字尚未经 Federal Register 原文核实，以 CBP 最新公告为准。`,
      `The fee schedule for this date (FY${feeSchedule.fiscalYear}) is pending verification against the Federal Register; CBP bulletins prevail.`,
    ));
  }

  // 2. 基础税率（MFN）
  const mfnEntry = resolveMfnEntry(snapshot, input, hts8);
  if (!mfnEntry) {
    throw new CalcError(
      'HTS_NOT_FOUND',
      t(
        `HTS ${hts8} 未命中本地税则库，试试英文关键词或粘贴 8/10 位编码`,
        `HTS ${hts8} was not found in the local tariff library — try an English keyword or paste an 8/10-digit code`,
      ),
    );
  }
  const parsedBase = parseRateExpression(mfnEntry.general);
  const baseEval = evaluateRate(parsedBase, V, input.weightKg, input.units);
  if (baseEval.needsWeight) {
    throw new CalcError(
      'MISSING_WEIGHT',
      t(
        `该 HTS 基础税率为从量/复合税（${rateLabel(parsedBase, loc)}），必须输入净重`,
        `This HTS carries a specific/compound rate (${rateLabel(parsedBase, loc)}) — net weight is required`,
      ),
    );
  }
  if (parsedBase.kind === 'unsupported') {
    warnings.push(t(
      '基础税率含不可自动计算的税目，结果不完整，请查看 USITC 原文。',
      'The base rate is not machine-computable; the result is incomplete — see the USITC text.',
    ));
  }
  const mfnAdValoremPct =
    parsedBase.kind === 'adValorem'
      ? parsedBase.ratePct
      : parsedBase.kind === 'compound'
        ? parsedBase.ratePct
        : parsedBase.kind === 'compoundUnit'
          ? parsedBase.ratePct
          : null;
  layers.push({
    kind: 'mfn',
    id: `mfn:${hts8}`,
    name: t('基础税率（MFN）', 'Base duty (MFN)'),
    nameEn: 'Base duty (MFN)',
    rateLabel: rateLabel(parsedBase, loc),
    amount: baseEval.amount ?? 0,
    amountKnown: baseEval.amount !== null,
    effectiveFrom: snapshot.asOf,
    status: layerStatus(snapshot.asOf, undefined, entryDate, asOf),
    legalBasis: 'HTS Column 1 general rate',
    source: { title: 'USITC Harmonized Tariff Schedule', url: 'https://hts.usitc.gov/' },
    note:
      parsedBase.kind === 'unsupported'
        ? t(
          `复杂税目——${parsedBase.reason}，请查看 USITC 原文`,
          `Non-simple provision (${parsedBase.reasonEn}) — check the USITC text`,
        )
        : parsedBase.kind === 'compoundUnit'
          ? t(
            '每件从量 + 从价复合税；原文中从价项通常仅适用于部件（如表壳/表带），此处按申报全额近似——请以 USITC 原文为准',
            'Per-unit + ad valorem compound; the HTS text usually applies the % to a component (e.g. case and strap) — computed on the full declared value as an approximation, see the USITC text',
          )
          : mfnEntry.sample
            ? t('示意税率——待逐码核定', 'Sample rate — pending per-code verification')
            : undefined,
  });

  // 3. 对华 301 清单（origin == CN；各层均以 V 为税基相加，不复利）
  const isChina = originCountry === 'CN';
  let china301Exempt = false;
  if (isChina) {
    const chinaRecords = pickChina301(snapshot, hts8, entryDate);
    china301Exempt = isChina301Excluded(snapshot, hts8, entryDate);
    if (china301Exempt) {
      layers.push(exemptLayer(
        'china301',
        t('对华 301（豁免）', 'China Section 301 (excluded)'),
        'China Section 301 (excluded)',
        snapshot.asOf,
        entryDate,
        asOf,
        loc,
        t(
          '产品在对华 301 排除清单内，豁免期内该层为 0',
          'The product is on the China 301 exclusion list — zero while the exclusion is valid',
        ),
      ));
    } else {
      for (const record of chinaRecords) {
        layers.push({
          kind: 'china301',
          id: record.id,
          name: t(`对华 301 清单（List ${record.list}）`, `China Section 301 (List ${record.list})`),
          nameEn: `China Section 301 (List ${record.list})`,
          rateLabel: `${record.rate}%`,
          amount: (V * record.rate) / 100,
          amountKnown: true,
          effectiveFrom: record.effectiveFrom,
          effectiveTo: record.effectiveTo,
          status: layerStatus(record.effectiveFrom, record.effectiveTo, entryDate, asOf),
          legalBasis: record.legalBasis,
          source: record.source,
          chapter99: '9903.88',
          note: record.sample
            ? t('示意税率——待逐码核定', 'Sample rate — pending per-code verification')
            : undefined,
        });
      }
    }
  }

  // 4. Section 232（先于全球 301 判定：232 覆盖品免全球 301，07 §1.4 提示 1）
  const section232Records = pickSection232(snapshot, hts8, entryDate);
  for (const record of section232Records) {
    layers.push({
      kind: 'section232',
      id: record.id,
      name: record.name,
      nameEn: record.nameEn,
      rateLabel: `${record.rate}%`,
      amount: (V * record.rate) / 100,
      amountKnown: true,
      effectiveFrom: record.effectiveFrom,
      effectiveTo: record.effectiveTo,
      status: layerStatus(record.effectiveFrom, record.effectiveTo, entryDate, asOf),
      legalBasis: record.legalBasis,
      source: record.source,
      note: record.metalContentRule
        ? t(
          '金属衍生品：适用与否取决于金属含量规则，本估算可能未覆盖，请核查',
          'Steel/aluminium derivatives depend on metal-content rules; this estimate may not cover them — verify before use',
        )
        : record.unverifiedScope
          ? t(
            'HTS 范围为章节级示意，边界以官方公告附件为准',
            'The HTS scope is chapter-level and indicative; the official proclamation annex prevails',
          )
          : undefined,
    });
  }
  const coveredBy232 = section232Records.length > 0;

  // 5. 全球 301 计划（232 覆盖 / USMCA / 豁免表命中 → 豁免；封顶规则生效）
  if (originCountry !== 'US') {
    const tier = pickGlobal301Tier(snapshot, originCountry, entryDate);
    if (tier) {
      const excluded =
        coveredBy232 ||
        isUsmcaCountry(originCountry) ||
        isGlobal301Excluded(snapshot, hts8, originCountry);
      if (excluded) {
        const reason = coveredBy232
          ? t('该商品已被 Section 232 覆盖，免全球 301', 'Goods covered by Section 232 are exempt from the global 301 program')
          : isUsmcaCountry(originCountry)
            ? t('USMCA 合规货物豁免（资格由进口商主张）', 'USMCA-qualifying goods are exempt (claim made by the importer)')
            : t('命中全球 301 豁免表（U.S. note 52）', 'The product is exempt under the global 301 exclusion provisions (U.S. note 52)');
        layers.push(
          exemptLayer(
            'global301',
            t(`全球 301 计划（${originCountry}，豁免）`, `Global Section 301 (${originCountry}, excluded)`),
            `Global Section 301 (${originCountry}, excluded)`,
            tier.effectiveFrom,
            entryDate,
            asOf,
            loc,
            reason,
            snapshot.global301.litigation,
          ),
        );
      } else {
        let appliedRate = tier.rate;
        let capNote: string | undefined;
        if (tier.capCombinedWithMfn !== undefined) {
          if (mfnAdValoremPct !== null) {
            const capped = Math.min(appliedRate, Math.max(0, tier.capCombinedWithMfn - mfnAdValoremPct));
            if (capped < appliedRate) {
              capNote = t(
                `MFN+301 合计封顶 ${tier.capCombinedWithMfn}%：按 ${capped}% 执行`,
                `MFN+301 combined cap of ${tier.capCombinedWithMfn}% — applied at ${capped}%`,
              );
              appliedRate = capped;
            }
          } else {
            capNote = t(
              '该商品 MFN 非从价税，封顶规则需人工核对',
              'The base rate is not ad valorem — the cap must be checked manually',
            );
          }
        }
        layers.push({
          kind: 'global301',
          id: tier.id,
          name: t(`全球 301 计划（${originCountry} ${tier.rate}% 档）`, `Global Section 301 (${originCountry}, ${tier.rate}% tier)`),
          nameEn: `Global Section 301 (${originCountry}, ${tier.rate}% tier)`,
          rateLabel: `${appliedRate}%`,
          amount: (V * appliedRate) / 100,
          amountKnown: true,
          effectiveFrom: tier.effectiveFrom,
          effectiveTo: tier.effectiveTo,
          status: layerStatus(tier.effectiveFrom, tier.effectiveTo, entryDate, asOf, snapshot.global301.litigation),
          legalBasis: tier.legalBasis,
          source: tier.source,
          chapter99: tier.chapter99 ?? '9903.05',
          note: [
            tier.unverified
              ? t('档位税率尚未经官方原文核实', 'Tier rate pending verification against the official text')
              : undefined,
            capNote,
          ]
            .filter(Boolean)
            .join(loc === 'en' ? '; ' : '；') || undefined,
        });
        if (snapshot.global301.litigation) {
          warnings.push(t(
            '全球 301 层存在未决诉讼，最终以海关执行为准。',
            'The global 301 layer is in litigation — CBP enforcement prevails.',
          ));
        }
        if (tier.unverified) {
          warnings.push(t(
            `全球 301 的 ${originCountry} 档位税率尚未经官方原文核实，以 Federal Register 公告为准。`,
            `The ${originCountry} tier rate of the global 301 program is pending verification; the Federal Register notice prevails.`,
          ));
        }
      }
    }
  }

  // 5b. Section 338 国别附加税（与其它层相加；232 覆盖品不适用，Proclamations 11046–11048 §(2)）
  if (originCountry !== 'US' && !coveredBy232) {
    for (const record of pickSection338(snapshot, hts8, originCountry, entryDate)) {
      layers.push({
        kind: 'section338',
        id: record.id,
        name: record.name,
        nameEn: record.nameEn,
        rateLabel: `${record.rate}%`,
        amount: (V * record.rate) / 100,
        amountKnown: true,
        effectiveFrom: record.effectiveFrom,
        effectiveTo: record.effectiveTo,
        status: layerStatus(record.effectiveFrom, record.effectiveTo, entryDate, asOf),
        legalBasis: record.legalBasis,
        source: record.source,
        note: record.unverifiedScope
          ? t(
            'HTS 范围为部门级示意（公告附件为图片，未逐码录入），边界以公告 Annex II 为准',
            'The HTS scope is sector-level and indicative (the proclamation annex is an image, not yet itemized); Annex II prevails',
          )
          : undefined,
      });
      if (record.unverifiedScope) {
        warnings.push(t(
          `Section 338 层（${record.nameEn}）的 HTS 范围为示意，请对照公告附件确认是否命中。`,
          `The Section 338 layer (${record.nameEn}) uses an indicative HTS scope — confirm against the proclamation annex.`,
        ));
      }
    }
  }

  // 6. IEEPA 历史层：仅当申报日期落在 IEEPA 有效期内才进入计算（历史回算）
  for (const record of snapshot.ieepaHistorical) {
    if (!inEffect(record.effectiveFrom, record.effectiveTo, entryDate)) continue;
    const scopeHit =
      record.htsScope.kind === 'all' ||
      record.htsScope.values.includes(hts8.slice(0, 2));
    if (!scopeHit) continue;
    layers.push({
      kind: 'ieepa',
      id: record.id,
      name: record.name,
      nameEn: record.nameEn,
      rateLabel: `${record.rate}%`,
      amount: record.refundable ? (V * record.rate) / 100 : 0,
      amountKnown: true,
      effectiveFrom: record.effectiveFrom,
      effectiveTo: record.effectiveTo,
      status: 'historical',
      legalBasis: record.legalBasis,
      source: record.source,
      chapter99: record.chapter99,
      note: record.refundable
        ? t(
          'IEEPA 税款可经 CAPE 流程申请退税（9903.01/9903.02）',
          'IEEPA duties may be refundable via the CAPE process (9903.01/9903.02)',
        )
        : undefined,
    });
  }

  // 7. AD/CVD：只提示不算税
  const adCvd = pickAdCvd(snapshot, hts8, loc);

  // 8. 规费：MPF/HMF 是费用不是税
  const informalPostal = input.mode === 'postal' && V <= 2500;
  const entryType = informalPostal ? 'informal' : 'formal';
  if (input.mode === 'sea') {
    fees.push({
      id: 'hmf',
      name: t('港口维护费（HMF）', 'Harbor Maintenance Fee (HMF)'),
      nameEn: 'Harbor Maintenance Fee (HMF)',
      rateLabel: `${feeSchedule.hmfRate}%`,
      amount: (V * feeSchedule.hmfRate) / 100,
      basis: t(
        '26 U.S.C. §4461 / 19 CFR 24.24（仅海运/水运）',
        '26 U.S.C. §4461 / 19 CFR 24.24 (sea & water shipments only)',
      ),
    });
  }
  if (entryType === 'formal') {
    const rawMpf = (V * feeSchedule.mpfRate) / 100;
    const mpf = Math.min(Math.max(rawMpf, feeSchedule.mpfMin), feeSchedule.mpfMax);
    const manual = input.manualEntry ? feeSchedule.manualSurcharge : 0;
    fees.push({
      id: 'mpf',
      name: t('商品处理费（MPF）', 'Merchandise Processing Fee (MPF)'),
      nameEn: 'Merchandise Processing Fee (MPF)',
      rateLabel: t(
        `${feeSchedule.mpfRate}%（每票报关一次，min $${feeSchedule.mpfMin.toFixed(2)} / max $${feeSchedule.mpfMax.toFixed(2)}）`,
        `${feeSchedule.mpfRate}% (once per entry, min $${feeSchedule.mpfMin.toFixed(2)} / max $${feeSchedule.mpfMax.toFixed(2)})`,
      ),
      amount: mpf + manual,
      basis: t(
        `19 U.S.C. §58c，FY${feeSchedule.fiscalYear}（${feeSchedule.validFrom} 起）`,
        `19 U.S.C. §58c, FY${feeSchedule.fiscalYear} (from ${feeSchedule.validFrom})`,
      ),
      note: manual > 0
        ? t(
          `含手工申报附加 $${feeSchedule.manualSurcharge}`,
          `Includes the manual-entry surcharge of $${feeSchedule.manualSurcharge}`,
        )
        : undefined,
    });
  } else {
    const tier = feeSchedule.informalTiers.find((t2) => V <= t2.maxValue);
    warnings.push(t(
      '邮政小包 ≤$2,500 走非正式报关（ET11）口径：不收从价 MPF，改收固定规费。',
      'Postal shipments ≤$2,500 use informal entry (ET11): no ad-valorem MPF, a fixed fee applies instead.',
    ));
    fees.push({
      id: 'informal_fee',
      name: t('非正式报关规费（ET11）', 'Informal entry fee (ET11)'),
      nameEn: 'Informal entry fee (ET11)',
      rateLabel: t('固定规费', 'Fixed fee'),
      amount: tier ? tier.fee : 0,
      basis: t(
        `FY${feeSchedule.fiscalYear} 邮政非正式报关固定规费`,
        `FY${feeSchedule.fiscalYear} postal informal-entry fixed fee`,
      ),
      note: tier
        ? t(
          `货值 ≤$${tier.maxValue} 档`,
          `Value tier ≤$${tier.maxValue}`,
        )
        : t(
          '未命中档位（数据待核实），按 0 估算',
          'No tier matched (data pending verification); estimated as 0',
        ),
    });
  }

  // 9. 汇总（各层同税基相加；落地成本含运费不含税差复利）
  const totalDuty =
    layers.reduce((sum, l) => sum + (l.amountKnown ? l.amount : 0), 0) +
    fees.reduce((sum, f) => sum + f.amount, 0);
  const freight = input.freight ?? 0;
  const landedTotal = V + freight + totalDuty;
  const perUnit = landedTotal / input.units;

  let suggestedPrice: number | null = null;
  if (input.targetMargin !== undefined) {
    suggestedPrice = perUnit / (1 - input.targetMargin);
  }

  if (layers.some((l) => !l.amountKnown)) {
    warnings.push(t(
      '结果含不可自动计算的税目，落地成本为部分估算。',
      'The result includes a non-computable provision — the landed cost is a partial estimate.',
    ));
  }

  return {
    entryType,
    destCountry: dest.code,
    regime: 'US_FULL',
    layers,
    fees,
    adCvd,
    totalDuty,
    landedTotal,
    perUnit,
    suggestedPrice,
    effectiveTaxRate: (totalDuty / V) * 100,
    rulesetVersion: snapshot.version,
    asOf: snapshot.asOf,
    warnings,
  };
}

function exemptLayer(
  kind: DutyLayer['kind'],
  name: string,
  nameEn: string,
  effectiveFrom: ISODate,
  entryDate: ISODate,
  asOf: ISODate,
  locale: UiLocale,
  note: string,
  litigation?: { case: string; url: string },
): DutyLayer {
  return {
    kind,
    id: `${kind}:exempt`,
    name,
    nameEn,
    rateLabel: L(locale)('豁免', 'Exempt'),
    amount: 0,
    amountKnown: true,
    effectiveFrom,
    status: layerStatus(effectiveFrom, undefined, entryDate, asOf, litigation),
    legalBasis: 'Exclusion / exemption provision',
    source: { title: 'USTR Section 301 actions (FR 2026-15181)', url: 'https://www.federalregister.gov/documents/2026/07/28/2026-15181/notice-of-actions-in-section-301-investigations-of-acts-policies-and-practices-of-various-economies' },
    note,
  };
}

// ---------------------------------------------------------------------------
// 输入校验
// ---------------------------------------------------------------------------

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function addDays(date: ISODate, days: number): ISODate {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function validateInput(snapshot: RulesetSnapshot, input: CalcInput, _dest?: DestinationConfig): void {
  const t = L(input.locale);
  if (!Number.isFinite(input.value) || input.value <= 0) {
    throw new CalcError('INVALID_VALUE', t('货值必须大于 0', 'Declared value must be greater than 0'));
  }
  if (input.value > 10_000_000) {
    throw new CalcError('INVALID_VALUE', t('货值不能超过 $10,000,000', 'Declared value cannot exceed $10,000,000'));
  }
  if (!Number.isInteger(input.units) || input.units <= 0) {
    throw new CalcError('INVALID_UNITS', t('数量必须为正整数', 'Units must be a positive integer'));
  }
  if (input.weightKg !== undefined && (!Number.isFinite(input.weightKg) || input.weightKg <= 0)) {
    throw new CalcError('INVALID_WEIGHT', t('净重必须大于 0', 'Net weight must be greater than 0'));
  }
  if (!DATE_RE.test(input.entryDate)) {
    throw new CalcError('INVALID_DATE', t('申报日期格式应为 YYYY-MM-DD', 'Entry date must be YYYY-MM-DD'));
  }
  if (input.entryDate > addDays(snapshot.asOf, 90)) {
    throw new CalcError('INVALID_DATE', t(
      `申报日期不能晚于 ${addDays(snapshot.asOf, 90)}（今天 + 90 天）`,
      `Entry date cannot be later than ${addDays(snapshot.asOf, 90)} (today + 90 days)`,
    ));
  }
  if (input.targetMargin !== undefined) {
    if (!Number.isFinite(input.targetMargin) || input.targetMargin <= 0 || input.targetMargin > 0.9) {
      throw new CalcError('INVALID_MARGIN', t('目标毛利率应在 0–90% 之间', 'Target margin must be between 0 and 90%'));
    }
  }
}
