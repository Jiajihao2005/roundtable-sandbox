// 圆桌 —— 核心类型
// 注意：Node 原生类型剥离只支持可擦除语法，这里不用 enum / namespace / 参数属性。

export interface Claim {
  text: string;
  refs: string[];
}

export type ProviderKind = 'mock' | 'openai-compatible' | 'anthropic';

export interface ModelDef {
  id: string;
  name: string;
  icon: string;
  tags: string[];
  family: string;
  provider: ProviderKind;
  /** 实际调用时传给服务商的模型名，例如 gpt-4o-mini / claude-... */
  apiModel?: string;
  /** openai-compatible / anthropic 的接口地址（可选，有默认值） */
  baseUrl?: string;
  /** 存放 API key 的环境变量名，默认 OPENAI_API_KEY / ANTHROPIC_API_KEY */
  keyEnv?: string;
}

/** 硬边界：代码强制执行，规则提案不可改 */
export interface HardConfig {
  maxSeats: number;
  maxModels: number;
  sameOriginLimit: number;
  sameOriginCooldown: number; // 拉同源冷却（轮）
  kickCooldown: number; // 踢人冷却（轮）
  reinviteAfterKickCooldown: number; // 被踢后多少轮内不可拉回（轮）
  consecutiveEmptyThreshold: number;
  maxRounds: number | null; // null = 无限
  tokenLimit: number | null; // null = 无限
  timeLimitSec: number | null; // null = 无限
  ruleProposalThreshold: number; // 改规则附议门槛（硬规则）
  inviteEndorsementThreshold: number; // 拉人附议门槛
  kickEndorsementThreshold: number; // 踢人附议门槛
  minStopRound: number; // 前 N 轮不能提议停止（防过早收场）
  stopProposalThreshold: number | 'half'; // 停止提议所需「其他在场席位」附议数；'half' = ceil(在场/2)
}

/** 可演化规则：白名单，达到门槛生效，调度器照做 */
export interface Rules {
  speakCooldown: number;
  inviteCooldown: number;
  questionQuota: number | null; // 每席提问上限；null = 不限
}

export interface SeatCapabilities {
  net: boolean;
  localTools: boolean;
  shell: boolean;
}

export interface Seat {
  id: string; // S1, S2, ...
  modelId: string;
  joinedRound: number; // 从这一轮开始行动
  invitedRound: number; // 被拉入的轮次（种子为 0）
  invitedBy: string | null;
  inviteReason: { gap: string; whyNotCovered: string } | null;
  status: 'present' | 'kicked';
  kickedRound?: number;
  kickedBy?: string;
  kickReason?: string;
  replacementPlan?: string;
  capabilities: SeatCapabilities;
  lastSpeakRound: number | null;
  lastInviteRound: number | null;
  lastKickRound: number | null;
  askCount: number;
  speakCount: number;
  /** read_board 翻到的旧留言，下一轮随工作视图交给该席位 */
  readSlip?: { forRound: number; events: string[] };
}

export type EventType =
  | 'round_marker'
  | 'system_start'
  | 'system_terminate'
  | 'system_notice'
  | 'speak'
  | 'invite'
  | 'seat_joined'
  | 'kick'
  | 'seat_left'
  | 'rule_proposal'
  | 'rule_effective'
  | 'ask_user'
  | 'ask_expired'
  | 'chair_input'
  | 'propose_stop'
  | 'endorse'
  | 'tool_call'
  | 'tool_result'
  | 'capability_change'
  | 'config_change'
  | 'empty_round'
  | 'rejected_action';

export type EventStatus =
  | 'ok'
  | 'applied'
  | 'rejected'
  | 'pending'
  | 'queued'
  | 'open'
  | 'effective'
  | 'lapsed'
  | 'unprocessed'
  | 'expired'
  | 'replied'
  | 'injected'
  | 'recorded';

export interface BoardEvent {
  id: string; // E12
  seq: number;
  round: number;
  type: EventType;
  actor: string; // 'S1' | 'system' | 'chair'
  status: EventStatus;
  text?: string;
  reason?: string;
  [k: string]: unknown;
}

export interface TokenUsage {
  input: number;
  output: number;
  total: number;
}

export interface Brief {
  title: string;
  description: string;
  question: string;
  deliverable: string;
  stakes: string;
}

export interface ChairQueueItem {
  id: string;
  kind: 'reply' | 'note';
  text: string;
  to: string; // 'all' | seatId
  replyTo: string | null;
  createdAt: number;
}

export type TerminationReason =
  | 'manual'
  | 'budget_tokens'
  | 'budget_time'
  | 'round_limit'
  | 'seat_limit'
  | 'empty_rounds'
  | 'stop_proposal';

export interface TerminationInfo {
  reason: TerminationReason;
  round: number;
  detail?: string;
}

export interface RoundSubmission {
  seatId: string;
  actions: unknown[];
  parseError?: boolean;
  raw?: string;
  error?: string;
}

export interface RoundLogEntry {
  round: number;
  submissions: { seatId: string; actionCount: number; parseError?: boolean; error?: string; raw?: string }[];
  injected: boolean;
  accepted: number;
  rejected: number;
  unprocessed: number;
  empty: boolean;
}

export interface MeetingState {
  id: string;
  createdAt: string;
  brief: Brief;
  config: HardConfig;
  pool: ModelDef[];
  rules: Rules;
  driverKind: 'mock' | 'live';
  /** 复盘模型；null = 跟随首任席位所在的模型 */
  reviewModelId?: string | null;
  /** 无尽模式：关闭一切自动终止（停止提议 / 空轮 / 轮次 / 预算），只有主席手动「结束这局」才结束 */
  endless?: boolean;
  phase: 'ready' | 'running' | 'ended';
  round: number;
  seats: Seat[];
  events: BoardEvent[];
  nextSeq: number;
  emptyStreak: number;
  usage: TokenUsage;
  startedAtMs: number | null;
  endedAtMs: number | null;
  termination: TerminationInfo | null;
  chairQueue: ChairQueueItem[];
  review: ReviewReport | null;
  reviewUsage: TokenUsage | null;
  roundLog: RoundLogEntry[];
  /** 本轮进行中的实时预览：每席一回来就写一条，轮末清空（只给前端看，不参与结算） */
  live?: LiveDraft[];
  /** 服务端运行节奏（毫秒），不参与规则 */
  paceMs?: number;
}

/** 回合进行中，某一席刚返回、还没结算的动作预览 */
export interface LiveDraft {
  round: number;
  seatId: string;
  actions: unknown[];
  text?: string;
  error?: string;
  /** 还在等这一席回复（流式进行中） */
  pending?: boolean;
  /** 已累计的正文（流式） */
  streaming?: string;
  /** 已累计的思考（流式） */
  reasoning?: string;
}

// ---------------- 复盘 ----------------

export interface RefItem {
  text: string;
  refs: string[];
  verified: boolean;
  note?: string;
}

export interface ReviewStopProposal {
  eventId: string;
  proposer: string;
  reason: string;
  claims: Claim[];
  endorsers: string[];
  required: number | null;
  status: string;
}

export interface SameOriginStat {
  share: number;
  sameOriginSpeaks: number;
  totalSpeaks: number;
  seats: string[];
  byModel: Record<string, { seats: string[]; speaks: number }>;
}

export interface ReviewReport {
  generatedAt: string;
  generatedBy: 'model' | 'deterministic';
  /** 实际写叙述的复盘模型（确定性复盘时为 null / 缺省） */
  reviewedBy?: { modelId: string; modelName: string } | null;
  topic: Brief;
  positions: { seat: string; modelName?: string; text: string; refs: string[]; verified: boolean }[];
  disagreements: RefItem[];
  consensus: RefItem[];
  risks: RefItem[];
  timeline: { round?: number; text: string; refs: string[]; verified: boolean }[];
  participants: {
    seat: string;
    modelId: string;
    modelName: string;
    joinedRound: number;
    invitedBy: string | null;
    status: string;
    leftRound?: number;
    kickedBy?: string;
    kickReason?: string;
  }[];
  ruleEvolution: { eventId: string; round: number; text: string }[];
  stopProposals: ReviewStopProposal[];
  endorsements: { eventId: string; actor: string; target: string; status: string; round: number; reason?: string }[];
  userQuestions: { eventId: string; seat: string; question: string; whyOnlyUser: string; status: string; reply?: string; round: number }[];
  chairInputs: { eventId: string; round: number; to: string; text: string; replyTo: string | null }[];
  unresolved: { eventId: string; seat: string; question: string }[];
  rejectedProposals: { eventId: string; actor: string; type: string; reason: string; original: string }[];
  emptyRounds: { round: number; eventId: string; streak: number }[];
  sameOrigin: SameOriginStat;
  usage: { meeting: TokenUsage; review: TokenUsage | null; elapsedSec: number; rounds: number; termination: TerminationInfo | null };
  verification: {
    refsChecked: number;
    invalidRefs: { where: string; ref: string }[];
    unverifiedClaims: number;
  };
  notes: string[];
}

export interface ToolCallContext {
  state: MeetingState;
  seat: Seat;
  tool: string;
  args: Record<string, unknown>;
}

export type ToolRunner = (ctx: ToolCallContext) => Promise<string>;
