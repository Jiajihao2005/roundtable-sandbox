import type { HardConfig, ModelDef, Rules, SeatCapabilities, TerminationReason } from './types.ts';

export const RECENT_WINDOW = 20;

export const DEFAULT_CONFIG: HardConfig = {
  maxSeats: 8,
  maxModels: 8,
  sameOriginLimit: 12,
  sameOriginCooldown: 0,
  kickCooldown: 0,
  reinviteAfterKickCooldown: 0,
  consecutiveEmptyThreshold: 3,
  maxRounds: null,
  tokenLimit: null,
  timeLimitSec: null,
  ruleProposalThreshold: 0,
  inviteEndorsementThreshold: 0,
  kickEndorsementThreshold: 0,
  minStopRound: 0,
  stopProposalThreshold: 'half',
};

export function defaultRules(_config: HardConfig): Rules {
  return {
    speakCooldown: 0,
    inviteCooldown: 0,
    questionQuota: null,
  };
}

/** 可演化规则白名单（硬编码，元规则不可通过提案修改） */
export const RULE_SPECS: Record<string, { kind: 'int' | 'bool'; min?: number; max?: number; label: string }> = {
  speakCooldown: { kind: 'int', min: 0, max: 10, label: '发言冷却（轮）' },
  inviteCooldown: { kind: 'int', min: 0, max: 10, label: '拉人冷却（轮）' },
  questionQuota: { kind: 'int', min: 1, max: 50, label: '每席提问配额' },
};

/** 元规则：席位提案提到这些名字一律按元规则拒绝，记被拒提议 */
export const META_RULE_NAMES = new Set([
  'maxSeats', 'maxModels', 'maxRounds', 'tokenLimit', 'timeLimitSec', 'budget', 'budgetTokens', 'budgetTime',
  'stopProposalThreshold', 'stopThreshold', 'stopEndorsements', 'termination', 'terminationPriority',
  'sameOriginLimit', 'sameOriginCooldown', 'consecutiveEmptyThreshold', 'kickCooldown', 'reinviteAfterKickCooldown',
  'userMessageQuota', 'userMessageExpiryRounds', 'permissions', 'capabilities', 'audit', 'userCannotBeKicked',
  'schedulerCannotBeKicked', 'ruleProposalThreshold', 'inviteEndorsementThreshold', 'kickEndorsementThreshold', 'minStopRound', 'meta',
]);

export const TERMINATION_LABELS: Record<TerminationReason, string> = {
  manual: '手动停止',
  budget_tokens: 'token 预算耗尽',
  budget_time: '时间预算耗尽',
  round_limit: '轮次上限',
  seat_limit: '席位上限',
  empty_rounds: '连续空轮',
  stop_proposal: '停止提议生效',
};

export const TOOL_CAPS: Record<string, keyof SeatCapabilities> = {
  web_fetch: 'net',
  fs_read: 'localTools',
  fs_write: 'localTools',
  fs_list: 'localTools',
  shell: 'shell',
};

export const CAP_LABELS: Record<keyof SeatCapabilities, string> = {
  net: '联网',
  localTools: '本地工具',
  shell: 'shell',
};

/** 唯一的默认模型：ZhenAPI 聚合网关（一个 key 通吃）。想换底层模型，改 apiModel 就行。 */
export const DEFAULT_POOL: ModelDef[] = [
  { id: 'aggregate', name: '聚合模型', icon: '✺', tags: ['通用'], family: 'ZhenAPI', provider: 'openai-compatible', apiModel: 'deepseek-flash', baseUrl: 'https://api.zhenapi.net/v1', keyEnv: 'ZHENAPI_API_KEY' },
];

/** 「加模型」弹窗里的预设：同一个聚合模型（池里没了可以再点回来） */
export const LIVE_PRESET: ModelDef[] = [
  { id: 'aggregate', name: '聚合模型', icon: '✺', tags: ['通用'], family: 'ZhenAPI', provider: 'openai-compatible', apiModel: 'deepseek-flash', baseUrl: 'https://api.zhenapi.net/v1', keyEnv: 'ZHENAPI_API_KEY' },
];

/** 硬边界字段的合法范围（运行中手动修改也走这里校验） */
export const CONFIG_FIELDS: Record<keyof HardConfig, { kind: 'int' | 'int|null' | 'half'; min?: number; max?: number; label: string }> = {
  maxSeats: { kind: 'int', min: 2, max: 16, label: '最多席位数' },
  maxModels: { kind: 'int', min: 1, max: 12, label: '最多模型数' },
  sameOriginLimit: { kind: 'int', min: 1, max: 12, label: '同源席位上限' },
  sameOriginCooldown: { kind: 'int', min: 0, max: 30, label: '拉同源冷却（轮）' },
  kickCooldown: { kind: 'int', min: 0, max: 30, label: '踢人冷却（轮）' },
  reinviteAfterKickCooldown: { kind: 'int', min: 0, max: 30, label: '被踢后不可拉回（轮）' },
  consecutiveEmptyThreshold: { kind: 'int', min: 1, max: 20, label: '连续空轮阈值' },
  maxRounds: { kind: 'int|null', min: 1, max: 1000, label: '轮次上限' },
  tokenLimit: { kind: 'int|null', min: 1, max: 1e9, label: 'token 上限' },
  timeLimitSec: { kind: 'int|null', min: 1, max: 86400, label: '时间上限（秒）' },
  ruleProposalThreshold: { kind: 'int', min: 0, max: 10, label: '改规则附议门槛' },
  inviteEndorsementThreshold: { kind: 'int', min: 0, max: 10, label: '拉人附议门槛' },
  kickEndorsementThreshold: { kind: 'int', min: 0, max: 10, label: '踢人附议门槛' },
  minStopRound: { kind: 'int', min: 0, max: 50, label: '停止提议最小轮数' },
  stopProposalThreshold: { kind: 'half', min: 1, max: 10, label: '停止提议附议门槛' },
};
