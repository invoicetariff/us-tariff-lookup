import rulesetSeedJson from '../data/ruleset-seed.json';
import { RulesetSnapshot } from './types';

export * from './types';
export * from './parseRate';
export {
  calculateLandedCost,
  findMfnEntry,
  normalizeHts,
  pickFeeSchedule,
  roundMoney,
} from './engine';
export { searchHts, tryNormalizeHts } from './search';
export type { HtsSearchHit } from './search';
export {
  destinations,
  destinationsVersion,
  destinationsAsOf,
  fxAsOf,
  fxSource,
  findDestination,
  isEuMember,
  EU_MEMBERS,
} from './destinations';
export {
  changelogEntries,
  changelogVersion,
  findChangelogEntry,
} from './changelog';
export type { ChangelogEntry, ChangelogLayer, ChangelogStatus } from './changelog';
export {
  RefundInputError,
  addYears,
  assessRefundChannels,
  diffDays,
  estimateIeepaRefund,
  findRefundChannel,
  refundChannels,
  refundMeta,
  refundNote,
  refundTableAsOf,
  refundTableVersion,
} from './refund';
export type {
  ChannelAssessment,
  IeepaEstimateResult,
  IeepaEstimatorInput,
  RefundChannel,
  RefundChannelId,
  RefundChannelInput,
  RefundChannelStatus,
  RefundWindow,
} from './refund';
export {
  entryNumberCheckDigit,
  entryNumberIsValid,
  estimateFromParsedEntry,
  parseEntrySummaryText,
  validateParsedEntry,
} from './parse7501';
export type {
  EntryIssueCode,
  EntryLineVerdict,
  EntryRefundEstimate,
  EntryValidation,
  Parsed7501,
  Parsed7501Line,
} from './parse7501';

/** 仓库内置的当前规则快照（构建期随包发布；数据管道发布新版本时替换此文件） */
export const rulesetSeed = rulesetSeedJson as RulesetSnapshot;
