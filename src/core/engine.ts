// 调度器核心：只做轮次推进、动作校验和硬规则结算。不讨论、不派活、不点名。
import type {
  BoardEvent, Brief, ChairQueueItem, Claim, EventType, HardConfig, MeetingState, ModelDef, RoundSubmission, Seat, SeatCapabilities, TerminationReason, ToolRunner,
} from './types.ts';
import {
  CAP_LABELS, CONFIG_FIELDS, DEFAULT_CONFIG, DEFAULT_POOL, META_RULE_NAMES, RECENT_WINDOW, RULE_SPECS, TERMINATION_LABELS, TOOL_CAPS,
  defaultRules,
} from './defaults.ts';

export type ApplyResult = 'accepted' | 'rejected' | 'unprocessed';

const ACTION_TYPES = new Set(['speak', 'invite', 'kick', 'rule_proposal', 'ask_user', 'propose_stop', 'endorse', 'call_tool', 'read_board']);

let queueCounter = 0;

// ---------------- 小工具 ----------------

export function str(v: unknown): string {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return '';
}

export function truncate(s: string, n: number): string {
  return s.length > n ? s.slice(0, n) + '…' : s;
}

function seatNum(id: string): number {
  const m = /\d+/.exec(id);
  return m ? Number(m[0]) : 0;
}

function genId(): string {
  return 'm-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
}

export function presentSeats(state: MeetingState): Seat[] {
  return state.seats.filter(s => s.status === 'present').sort((a, b) => seatNum(a.id) - seatNum(b.id));
}

export function eventById(state: MeetingState, id: string): BoardEvent | undefined {
  return state.events.find(e => e.id === id);
}

export function modelById(state: MeetingState, id: string): ModelDef | undefined {
  return state.pool.find(m => m.id === id);
}

export function modelName(state: MeetingState, id: string): string {
  const m = modelById(state, id);
  return m ? m.name : id;
}

export function pushEvent(state: MeetingState, partial: Record<string, unknown> & { type: EventType; actor: string; status: string; round: number }): BoardEvent {
  const seq = state.nextSeq++;
  const ev = { ...partial, id: `E${seq}`, seq } as unknown as BoardEvent;
  state.events.push(ev);
  return ev;
}

export function elapsedSec(state: MeetingState): number {
  if (state.startedAtMs == null) return 0;
  const end = state.endedAtMs ?? Date.now();
  return Math.max(0, Math.round(((end - state.startedAtMs) / 1000) * 10) / 10);
}

export function overTokenBudget(state: MeetingState): boolean {
  return state.config.tokenLimit !== null && state.usage.total >= state.config.tokenLimit;
}

export function overTimeBudget(state: MeetingState): boolean {
  return state.config.timeLimitSec !== null && elapsedSec(state) >= state.config.timeLimitSec;
}

export function overBudget(state: MeetingState): boolean {
  return overTokenBudget(state) || overTimeBudget(state);
}

// ---------------- 配置校验 ----------------

export function validateConfigField(key: keyof HardConfig, value: unknown): { ok: true } | { ok: false; error: string } {
  const spec = CONFIG_FIELDS[key];
  if (!spec) return { ok: false, error: `未知硬边界字段：${String(key)}` };
  if (spec.kind === 'half') {
    if (value === 'half') return { ok: true };
    const n = Number(value);
    if (!Number.isInteger(n) || n < (spec.min ?? 1) || n > (spec.max ?? 10)) return { ok: false, error: `${spec.label} 需为 'half' 或 ${spec.min}–${spec.max} 的整数` };
    return { ok: true };
  }
  if (value === null) {
    if (spec.kind === 'int|null') return { ok: true };
    return { ok: false, error: `${spec.label} 不能为空` };
  }
  const n = Number(value);
  if (!Number.isInteger(n) || n < (spec.min ?? 0) || n > (spec.max ?? 1e9)) {
    return { ok: false, error: `${spec.label} 需为 ${spec.min}–${spec.max} 的整数${spec.kind === 'int|null' ? '或 null' : ''}` };
  }
  return { ok: true };
}

function normalizeModelDef(m: Partial<ModelDef>): ModelDef {
  return {
    id: String(m.id ?? '').trim(),
    name: String(m.name ?? m.id ?? '').trim(),
    icon: String(m.icon ?? '●').trim() || '●',
    tags: Array.isArray(m.tags) ? m.tags.map(String) : [],
    family: String(m.family ?? '').trim() || '未分组',
    provider: m.provider === 'anthropic' || m.provider === 'openai-compatible' ? m.provider : 'mock',
    apiModel: m.apiModel,
    baseUrl: m.baseUrl,
    keyEnv: m.keyEnv,
  };
}

// ---------------- 开局 ----------------

export interface CreateMeetingInput {
  id?: string;
  brief: Partial<Brief>;
  config?: Partial<HardConfig>;
  pool?: Partial<ModelDef>[];
  seedModelId: string;
  driverKind?: 'mock' | 'live';
  reviewModelId?: string | null;
  /** 开局预置席位（含种子在内，按 S1、S2… 顺序）；缺省 = 只有种子一席 */
  initialSeats?: string[];
  /** 无尽模式：关掉一切自动终止，只有手动能结束 */
  endless?: boolean;
  paceMs?: number;
}

function makeSeedSeat(modelId: string, index = 0): Seat {
  return {
    id: `S${index + 1}`,
    modelId,
    joinedRound: 1,
    invitedRound: 0,
    invitedBy: null,
    inviteReason: null,
    status: 'present',
    capabilities: { net: false, localTools: false, shell: false },
    lastSpeakRound: null,
    lastInviteRound: null,
    lastKickRound: null,
    askCount: 0,
    speakCount: 0,
  };
}

export function createMeeting(input: CreateMeetingInput): MeetingState {
  const pool = (input.pool && input.pool.length ? input.pool : DEFAULT_POOL).map(normalizeModelDef);
  if (pool.some(m => !m.id)) throw new Error('模型池存在空 id');
  if (new Set(pool.map(m => m.id)).size !== pool.length) throw new Error('模型池存在重复 id');
  const seed = pool.find(m => m.id === input.seedModelId);
  if (!seed) throw new Error(`种子模型不在模型池内：${input.seedModelId}`);
  const reviewModelId = input.reviewModelId ? String(input.reviewModelId) : null;
  if (reviewModelId && !pool.some(m => m.id === reviewModelId)) throw new Error(`复盘模型不在模型池内：${reviewModelId}`);

  const config: HardConfig = { ...DEFAULT_CONFIG, ...(input.config ?? {}) };
  for (const key of Object.keys(CONFIG_FIELDS) as (keyof HardConfig)[]) {
    const v = validateConfigField(key, config[key]);
    if (!v.ok) throw new Error(v.error);
  }

  // 开局预置席位（含种子，按 S1、S2… 顺序）；缺省只有种子一席
  const seedIds = Array.isArray(input.initialSeats) && input.initialSeats.length
    ? input.initialSeats.map(x => String(x).trim()).filter(Boolean)
    : [seed.id];
  const uniqueSeedIds = [...new Set(seedIds)];
  if (!uniqueSeedIds.length) throw new Error('预置席位为空');
  if (uniqueSeedIds[0] !== seed.id) throw new Error('第一个席位必须是主位种子模型');
  if (uniqueSeedIds.length > config.maxSeats) throw new Error(`预置席位（${uniqueSeedIds.length} 个）超过席位上限（${config.maxSeats}）`);
  for (const mid of uniqueSeedIds) {
    if (!pool.some(m => m.id === mid)) throw new Error(`预置席位模型不在模型池内：${mid}`);
  }
  const seats = uniqueSeedIds.map((mid, i) => makeSeedSeat(mid, i));

  const state: MeetingState = {
    id: input.id ?? genId(),
    createdAt: new Date().toISOString(),
    brief: {
      title: String(input.brief.title ?? '').trim() || '未命名局',
      description: String(input.brief.description ?? ''),
      question: String(input.brief.question ?? ''),
      deliverable: String(input.brief.deliverable ?? ''),
      stakes: String(input.brief.stakes ?? ''),
    },
    config,
    pool,
    rules: defaultRules(config),
    driverKind: input.driverKind ?? 'mock',
    reviewModelId,
    endless: input.endless === true,
    phase: 'ready',
    round: 0,
    seats,
    events: [],
    nextSeq: 1,
    emptyStreak: 0,
    usage: { input: 0, output: 0, total: 0 },
    startedAtMs: null,
    endedAtMs: null,
    termination: null,
    chairQueue: [],
    review: null,
    reviewUsage: null,
    roundLog: [],
    paceMs: input.paceMs,
  };
  return state;
}

export function startMeeting(state: MeetingState): void {
  if (state.phase !== 'ready') return;
  state.phase = 'running';
  state.startedAtMs = Date.now();
  pushEvent(state, {
    round: 0,
    type: 'system_start',
    actor: 'system',
    status: 'ok',
    text: `会议开始。当前 ${presentSeats(state).length} 席。系统不派活、不点名、不催。空轮、冷场、不拉人、沉默均合法并记录。`,
  });
}

// ---------------- 终止 ----------------

export function terminate(state: MeetingState, reason: TerminationReason, detail?: string, eventText?: string): void {
  if (state.termination) return;
  // 无尽模式：一切自动终止都关掉，只有 manual（主席手动「结束这局」）能终止
  if (state.endless && reason !== 'manual') return;
  state.termination = { reason, round: state.round, detail };
  state.phase = 'ended';
  state.endedAtMs = Date.now();
  state.chairQueue.length = 0;
  for (const ev of state.events) {
    if (ev.type === 'ask_user' && ev.status === 'pending') ev.status = 'expired';
    if ((ev.type === 'propose_stop' || ev.type === 'rule_proposal' || ev.type === 'invite') && (ev.status === 'open' || ev.status === 'queued' || ev.status === 'pending')) {
      ev.status = 'lapsed';
      ev.lapseReason = '会议终止，未结算';
    }
  }
  const label = TERMINATION_LABELS[reason] ?? reason;
  const text = eventText ?? `会议终止：原因=${detail ?? label}。进入复盘。`;
  pushEvent(state, { round: state.round, type: 'system_terminate', actor: 'system', status: 'ok', text, reason, detail: detail ?? label });
}

export function terminateBudget(state: MeetingState): boolean {
  if (state.endless) return false; // 无尽模式：预算也不会让它停
  if (overTokenBudget(state)) {
    terminate(state, 'budget_tokens', `token 预算耗尽（${state.usage.total}/${state.config.tokenLimit}）`);
    return true;
  }
  if (overTimeBudget(state)) {
    terminate(state, 'budget_time', `时间预算耗尽（${elapsedSec(state)}s/${state.config.timeLimitSec}s）`);
    return true;
  }
  return false;
}

export function manualStop(state: MeetingState): { ok: boolean; error?: string } {
  if (state.phase === 'ready') return { ok: false, error: '会议尚未开始' };
  if (state.phase === 'ended' || state.termination) return { ok: false, error: '会议已结束' };
  terminate(state, 'manual', '手动停止');
  return { ok: true };
}

// ---------------- 轮次 ----------------

/** 开始新一轮：轮次边界事件、用户留言过期、主席输入注入。返回本轮行动席位。 */
export function beginRound(state: MeetingState): { round: number; acting: Seat[] } {
  if (state.phase !== 'running') throw new Error('会议未在进行中');
  if (state.termination) throw new Error('会议已终止');
  state.round += 1;
  const r = state.round;
  const acting = presentSeats(state);
  pushEvent(state, { round: r, type: 'round_marker', actor: 'system', status: 'ok', text: `第 ${r} 轮开始。在场 ${acting.length} 席。` });

  // 主席输入：回复与主动纸条，下一轮全员可读。席位的提问不会中途过期，主席什么时候回都行。
  const queued = state.chairQueue.splice(0, state.chairQueue.length);
  for (const item of queued) {
    pushEvent(state, {
      round: r, type: 'chair_input', actor: 'chair', status: 'injected', text: item.text, to: item.to, replyTo: item.replyTo, queueId: item.id,
    });
  }
  return { round: r, acting };
}

/** 停止提议附议门槛：返回需要「其他在场席位」附议的数量。单席返回 Infinity。 */
export function stopEndorsementsRequired(state: MeetingState): number {
  const n = presentSeats(state).length;
  if (n < 2) return Infinity;
  const cfg = state.config.stopProposalThreshold;
  if (cfg === 'half') return Math.max(1, Math.ceil(n / 2));
  return Math.max(1, Number(cfg));
}

export function endorsersOf(state: MeetingState, targetId: string): string[] {
  return state.events
    .filter(e => e.type === 'endorse' && e.status === 'recorded' && e.targetEvent === targetId)
    .map(e => e.actor);
}

function normalizeClaims(a: Record<string, unknown>): { ok: boolean; claims: Claim[] } {
  const raw = a.claims;
  if (Array.isArray(raw)) {
    const claims: Claim[] = [];
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const it = item as Record<string, unknown>;
      const text = str(it.text).trim();
      if (!text) continue;
      const refs = Array.isArray(it.refs) ? it.refs.map(x => str(x).trim()).filter(Boolean) : [];
      claims.push({ text, refs });
    }
    return { ok: true, claims };
  }
  const summary = str(a.consensus_summary).trim();
  if (summary) {
    if (summary === '无共识') return { ok: true, claims: [] };
    return { ok: true, claims: [{ text: summary, refs: [] }] };
  }
  return { ok: false, claims: [] };
}

function canonicalPayload(type: string, a: Record<string, unknown>): Record<string, unknown> {
  switch (type) {
    case 'speak': return { content: str(a.content) };
    case 'invite': return { gap: str(a.gap), whyNotCovered: str(a.why_not_covered), suggestedModel: typeof a.suggested_model === 'string' ? a.suggested_model : null };
    case 'kick': return { target: str(a.target), kickReason: str(a.reason), replacementPlan: str(a.replacement_plan) };
    case 'rule_proposal': return { rule: str(a.rule), change: a.change, rationale: str(a.rationale) };
    case 'ask_user': return { question: str(a.question), whyOnlyUser: str(a.why_only_user) };
    case 'propose_stop': return { stopReason: str(a.reason), claims: normalizeClaims(a).claims };
    case 'endorse': return { targetEvent: str(a.target_event) };
    case 'call_tool': return { tool: str(a.tool), argsSummary: truncate(JSON.stringify(a.args ?? {}), 200) };
    case 'read_board': return {};
    default: return {};
  }
}

function recordRejected(state: MeetingState, round: number, seat: Seat, type: EventType, payload: Record<string, unknown>, reason: string): ApplyResult {
  pushEvent(state, { round, type, actor: seat.id, status: 'rejected', ...payload, reason });
  return 'rejected';
}

function recordUnprocessed(state: MeetingState, round: number, seat: Seat, raw: unknown): void {
  const a = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const type = str(a.type).trim();
  if (!ACTION_TYPES.has(type)) {
    pushEvent(state, { round, type: 'rejected_action', actor: seat.id, status: 'unprocessed', actionType: type, raw: truncate(JSON.stringify(raw), 300), reason: '会议已终止，未处理' });
    return;
  }
  pushEvent(state, { round, type: type as EventType, actor: seat.id, status: 'unprocessed', ...canonicalPayload(type, a), reason: '会议已终止，未处理' });
}

/** 调度器在模型池内按标签选人：先按当前硬边界剔除不可选的，再按标签命中数排序；无匹配返回 undefined */
function pickPoolModel(state: MeetingState, text: string): ModelDef | undefined {
  if (!state.pool.length) return undefined;
  const cfg = state.config;
  const round = state.round;
  const present = presentSeats(state);
  if (present.length + 1 > cfg.maxSeats) return undefined;
  const distinct = new Set(present.map(s => s.modelId));
  const eligible = state.pool.filter(m => {
    const same = present.filter(s => s.modelId === m.id);
    if (!distinct.has(m.id) && distinct.size + 1 > cfg.maxModels) return false;
    if (same.length >= cfg.sameOriginLimit) return false;
    if (same.length >= 1) {
      const lastInvited = Math.max(...same.map(s => s.invitedRound));
      if (round - lastInvited < cfg.sameOriginCooldown) return false;
    }
    const kickedRounds = state.seats.filter(s => s.status === 'kicked' && s.modelId === m.id && s.kickedRound != null).map(s => s.kickedRound as number);
    if (kickedRounds.length && round - Math.max(...kickedRounds) < cfg.reinviteAfterKickCooldown) return false;
    return true;
  });
  if (!eligible.length) return undefined;
  const hay = text.toLowerCase();
  const scored = eligible.map(m => ({
    m,
    score: m.tags.filter(t => t && hay.includes(t.toLowerCase())).length,
    used: present.filter(s => s.modelId === m.id).length,
  }));
  scored.sort((x, y) => (y.score - x.score) || (x.used - y.used));
  return scored[0].m;
}

// ---------------- 各动作结算 ----------------

function applySpeak(state: MeetingState, round: number, seat: Seat, a: Record<string, unknown>): ApplyResult {
  const content = str(a.content).trim();
  if (!content) return recordRejected(state, round, seat, 'speak', { content }, '发言内容为空');
  const cd = state.rules.speakCooldown;
  if (cd > 0 && seat.lastSpeakRound != null && round - seat.lastSpeakRound <= cd) {
    return recordRejected(state, round, seat, 'speak', { content }, `发言冷却中（冷却 ${cd} 轮）`);
  }
  pushEvent(state, { round, type: 'speak', actor: seat.id, status: 'ok', content: truncate(content, 8000) });
  seat.lastSpeakRound = round;
  seat.speakCount += 1;
  return 'accepted';
}

async function applyInvite(state: MeetingState, round: number, seat: Seat, a: Record<string, unknown>, existing?: BoardEvent): Promise<ApplyResult> {
  const gap = str(a.gap).trim();
  const why = str(a.why_not_covered).trim();
  const sugRaw = a.suggested_model;
  const sugStr = typeof sugRaw === 'string' ? sugRaw.trim() : '';
  const suggested = sugStr && sugStr.toLowerCase() !== 'null' && sugStr.toLowerCase() !== 'none' ? sugStr : null;
  const payload = { gap, whyNotCovered: why, suggestedModel: suggested };

  const rejectI = (reason: string): ApplyResult => {
    if (existing) {
      existing.status = 'rejected';
      existing.reason = reason;
      return 'rejected';
    }
    return recordRejected(state, round, seat, 'invite', payload, reason);
  };

  if (!gap || !why) return rejectI('格式不完整：缺 gap 或 why_not_covered');

  const cfg = state.config;
  const present0 = presentSeats(state);
  if (present0.length + 1 > cfg.maxSeats) return rejectI('人数上限');

  let model: ModelDef | undefined;
  if (suggested) {
    model = state.pool.find(m => m.id === suggested || m.name === suggested);
    if (!model) return rejectI('模型池无匹配');
  } else {
    model = pickPoolModel(state, `${gap} ${why}`);
    if (!model) return rejectI('模型池无匹配');
  }

  const present = presentSeats(state);

  // 硬边界 → 去重 → 冷却 → 门槛
  if (present.length + 1 > cfg.maxSeats) return rejectI('人数上限');
  const distinctModels = new Set(present.map(s => s.modelId));
  if (!distinctModels.has(model.id) && distinctModels.size + 1 > cfg.maxModels) return rejectI('模型数上限');

  const kickedRounds = state.seats
    .filter(s => s.status === 'kicked' && s.modelId === model.id && s.kickedRound != null)
    .map(s => s.kickedRound as number);
  if (kickedRounds.length && round - Math.max(...kickedRounds) < cfg.reinviteAfterKickCooldown) {
    return rejectI(`被踢冷却（${cfg.reinviteAfterKickCooldown} 轮内不可拉回）`);
  }

  const dup = state.events.some(e =>
    e.type === 'invite' && e.id !== existing?.id && e.modelId === model!.id &&
    (e.status === 'pending' || (e.status === 'applied' && e.round === round)));
  if (dup) return rejectI('重复拉人');

  if (state.rules.inviteCooldown > 0 && seat.lastInviteRound != null && round - seat.lastInviteRound <= state.rules.inviteCooldown) {
    return rejectI(`拉人冷却（${state.rules.inviteCooldown} 轮）`);
  }

  const sameModelPresent = present.filter(s => s.modelId === model!.id);
  if (sameModelPresent.length >= cfg.sameOriginLimit) return rejectI('同源上限');
  if (sameModelPresent.length >= 1) {
    const lastInvited = Math.max(...sameModelPresent.map(s => s.invitedRound));
    if (round - lastInvited < cfg.sameOriginCooldown) return rejectI(`同源冷却（${cfg.sameOriginCooldown} 轮）`);
  }

  const full = { ...payload, modelId: model.id, modelName: model.name };

  // 拉人投票：挂起，等别的席位附议达标后再真正执行。
  // 门槛收紧到「其他在场席位」数量以内：单席时没人可附议，直接生效（否则永远拉不了人）。
  const inviteThreshold = Math.max(0, Math.min(cfg.inviteEndorsementThreshold, presentSeats(state).length - 1));
  if (!existing && inviteThreshold > 0) {
    pushEvent(state, { round, type: 'invite', actor: seat.id, status: 'pending', ...full, thresholdAtOpen: inviteThreshold });
    return 'accepted';
  }

  // 执行：新席位从下一轮开始行动，默认零权限
  const seatId = `S${state.seats.length + 1}`;
  const newSeat: Seat = {
    id: seatId,
    modelId: model.id,
    joinedRound: round + 1,
    invitedRound: round,
    invitedBy: seat.id,
    inviteReason: { gap, whyNotCovered: why },
    status: 'present',
    capabilities: { net: false, localTools: false, shell: false },
    lastSpeakRound: null,
    lastInviteRound: null,
    lastKickRound: null,
    askCount: 0,
    speakCount: 0,
  };
  state.seats.push(newSeat);
  seat.lastInviteRound = round;
  if (existing) {
    existing.status = 'applied';
    existing.seatId = seatId;
    existing.modelId = model.id;
    existing.modelName = model.name;
  } else {
    pushEvent(state, { round, type: 'invite', actor: seat.id, status: 'applied', ...full, seatId });
  }
  pushEvent(state, { round, type: 'seat_joined', actor: 'system', status: 'ok', seatId, modelId: model.id, modelName: model.name, by: seat.id });

  // 达到席位上限即终止（按总纲口径）
  if (presentSeats(state).length >= cfg.maxSeats) {
    terminate(state, 'seat_limit', `席位达到上限 ${cfg.maxSeats}（${presentSeats(state).length}/${cfg.maxSeats}）`);
  }
  return 'accepted';
}

function applyKick(state: MeetingState, round: number, seat: Seat, a: Record<string, unknown>): ApplyResult {
  const targetId = str(a.target).trim();
  const reason = str(a.reason).trim();
  const plan = str(a.replacement_plan).trim();
  const payload = { target: targetId, kickReason: reason, replacementPlan: plan };
  if (!targetId || !reason || !plan) return recordRejected(state, round, seat, 'kick', payload, '格式不完整：缺 target / reason / replacement_plan');

  const target = state.seats.find(s => s.id === targetId && s.status === 'present');
  if (!target) return recordRejected(state, round, seat, 'kick', payload, '目标不在场（用户不可踢、调度器不可踢）');
  if (target.id === seat.id) return recordRejected(state, round, seat, 'kick', payload, '不能踢自己');

  const cd = state.config.kickCooldown;
  if (cd > 0 && seat.lastKickRound != null && round - seat.lastKickRound <= cd) {
    return recordRejected(state, round, seat, 'kick', payload, `踢人冷却（${cd} 轮）`);
  }

  // 踢人投票：挂起，等别的席位附议达标后再真正执行。门槛收紧到「其他在场席位」数量以内。
  const kickThreshold = Math.max(0, Math.min(state.config.kickEndorsementThreshold, presentSeats(state).length - 1));
  if (kickThreshold > 0) {
    pushEvent(state, { round, type: 'kick', actor: seat.id, status: 'pending', ...payload, thresholdAtOpen: kickThreshold });
    return 'accepted';
  }
  const ev = pushEvent(state, { round, type: 'kick', actor: seat.id, status: 'applied', ...payload });
  return applyKickEffect(state, round, ev);
}

function lapseProposalsOf(state: MeetingState, round: number, seatId: string): void {
  for (const ev of state.events) {
    if (ev.actor !== seatId) continue;
    if (!(ev.status === 'open' || ev.status === 'pending' || ev.status === 'queued')) continue;
    if (ev.type === 'propose_stop') {
      ev.status = 'lapsed';
      ev.lapseReason = '提议者已离开';
      pushEvent(state, { round, type: 'system_notice', actor: 'system', status: 'ok', text: `停止提议 ${ev.id} 失效：提议者已离开；原文保留。` });
    } else if (ev.type === 'rule_proposal') {
      ev.status = 'lapsed';
      ev.lapseReason = '提议者已离开';
      pushEvent(state, { round, type: 'system_notice', actor: 'system', status: 'ok', text: `规则提案 ${ev.id} 失效：提议者已离开；原文保留。` });
      if (ev.thresholdAtOpen != null && !state.events.some(e => e.type === 'rule_proposal' && e.status === 'open')) {
        const next = state.events.find(e => e.type === 'rule_proposal' && e.status === 'queued');
        if (next) { next.status = 'open'; next.thresholdAtOpen = state.config.ruleProposalThreshold; }
      }
    } else if (ev.type === 'invite') {
      ev.status = 'lapsed';
      ev.lapseReason = '提议者已离开';
      pushEvent(state, { round, type: 'system_notice', actor: 'system', status: 'ok', text: `拉人提议 ${ev.id} 失效：提议者已离开；原文保留。` });
    } else if (ev.type === 'kick') {
      ev.status = 'lapsed';
      ev.lapseReason = '提议者已离开';
      pushEvent(state, { round, type: 'system_notice', actor: 'system', status: 'ok', text: `踢人提议 ${ev.id} 失效：提议者已离开；原文保留。` });
    }
  }
}

function applyKickEffect(state: MeetingState, round: number, proposal: BoardEvent): ApplyResult {
  const targetId = str(proposal.target);
  const reason = str(proposal.kickReason);
  const plan = str(proposal.replacementPlan);
  const target = state.seats.find(s => s.id === targetId && s.status === 'present');
  if (!target) {
    proposal.status = 'lapsed';
    proposal.lapseReason = '目标已不在场';
    return 'accepted';
  }
  const kicker = state.seats.find(s => s.id === proposal.actor && s.status === 'present');
  if (!kicker) {
    proposal.status = 'lapsed';
    proposal.lapseReason = '提议者已离开';
    return 'accepted';
  }
  proposal.status = 'applied';
  target.status = 'kicked';
  target.kickedRound = round;
  target.kickedBy = kicker.id;
  target.kickReason = reason;
  target.replacementPlan = plan;
  kicker.lastKickRound = round;
  pushEvent(state, { round, type: 'seat_left', actor: 'system', status: 'ok', seatId: target.id, by: kicker.id, kickReason: reason, replacementPlan: plan });
  lapseProposalsOf(state, round, target.id);
  return 'accepted';
}

function applyRuleProposal(state: MeetingState, round: number, seat: Seat, a: Record<string, unknown>): ApplyResult {
  const rule = str(a.rule).trim();
  const rationale = str(a.rationale).trim();
  const changeRaw = a.change;
  const base = { rule, change: changeRaw, rationale };
  if (!rule || !rationale || changeRaw === undefined || changeRaw === null) return recordRejected(state, round, seat, 'rule_proposal', base, '格式不完整：缺 rule / change / rationale');
  if (META_RULE_NAMES.has(rule)) return recordRejected(state, round, seat, 'rule_proposal', base, '元规则不可改');
  const spec = RULE_SPECS[rule];
  if (!spec) return recordRejected(state, round, seat, 'rule_proposal', base, '规则不在白名单');

  let change: number | boolean;
  if (spec.kind === 'bool') {
    if (typeof changeRaw !== 'boolean') return recordRejected(state, round, seat, 'rule_proposal', base, `规则值非法：${rule} 需为 true/false`);
    change = changeRaw;
  } else {
    const n = typeof changeRaw === 'number' ? changeRaw : (typeof changeRaw === 'string' && changeRaw.trim() !== '' ? Number(changeRaw) : NaN);
    if (!Number.isInteger(n) || n < (spec.min ?? 0) || n > (spec.max ?? 0)) {
      return recordRejected(state, round, seat, 'rule_proposal', base, `规则值非法：${rule} 需为 ${spec.min}–${spec.max} 的整数`);
    }
    change = n;
  }

  const openExists = state.events.some(e => e.type === 'rule_proposal' && e.status === 'open');
  const status = openExists ? 'queued' : 'open';
  // 改规则门槛收紧到「其他在场席位」数量以内
  const ruleThreshold = Math.max(0, Math.min(state.config.ruleProposalThreshold, presentSeats(state).length - 1));
  const ev = pushEvent(state, {
    round, type: 'rule_proposal', actor: seat.id, status, rule, change, rationale, proposedRound: round,
    thresholdAtOpen: ruleThreshold,
  });
  // 门槛 0 = 无需附议，立即生效
  if (ruleThreshold <= 0 && ev.status === 'open') {
    applyRuleChange(state, ev);
  }
  return 'accepted';
}

function applyRuleChange(state: MeetingState, proposal: BoardEvent): void {
  const rule = str(proposal.rule);
  if (!(rule in RULE_SPECS)) return;
  (state.rules as unknown as Record<string, unknown>)[rule] = proposal.change;
  proposal.status = 'effective';
  proposal.effectiveRound = state.round;
  const got = endorsersOf(state, proposal.id).length;
  pushEvent(state, {
    round: state.round, type: 'rule_effective', actor: 'system', status: 'ok',
    text: `规则生效：${rule} = ${String(proposal.change)}（提案 ${proposal.id}，附议 ${got}/${proposal.thresholdAtOpen ?? 1}）。`,
    proposalId: proposal.id, rule, change: proposal.change,
  });
  const next = state.events.find(e => e.type === 'rule_proposal' && e.status === 'queued');
  if (next) {
    next.status = 'open';
    next.thresholdAtOpen = state.config.ruleProposalThreshold;
    pushEvent(state, { round: state.round, type: 'system_notice', actor: 'system', status: 'ok', text: `规则提案 ${next.id} 离开待议队列，进入待议。` });
  }
}

function applyAskUser(state: MeetingState, round: number, seat: Seat, a: Record<string, unknown>): ApplyResult {
  const question = str(a.question).trim();
  const why = str(a.why_only_user).trim();
  const base = { question, whyOnlyUser: why };
  if (!question || !why) return recordRejected(state, round, seat, 'ask_user', base, '格式不完整：缺 question / why_only_user');
  const qq = state.rules.questionQuota;
  if (qq != null && seat.askCount >= qq) return recordRejected(state, round, seat, 'ask_user', base, `提问配额已用完（${qq}）`);
  pushEvent(state, {
    round, type: 'ask_user', actor: seat.id, status: 'pending', question: truncate(question, 500), whyOnlyUser: truncate(why, 500),
    askedRound: round,
  });
  seat.askCount += 1;
  return 'accepted';
}

function applyProposeStop(state: MeetingState, round: number, seat: Seat, a: Record<string, unknown>): ApplyResult {
  const stopReason = str(a.reason).trim();
  const norm = normalizeClaims(a);
  const base = { stopReason, claims: norm.claims };
  if (!stopReason) return recordRejected(state, round, seat, 'propose_stop', base, '格式不完整：缺 reason');
  if (!norm.ok) return recordRejected(state, round, seat, 'propose_stop', base, '格式不完整：缺 claims（可为空数组表示无共识）');
  if (state.endless) return recordRejected(state, round, seat, 'propose_stop', base, '本局是无尽模式：停止提议不生效——只有主席手动「结束这局」才会结束');
  if (presentSeats(state).length < 2) return recordRejected(state, round, seat, 'propose_stop', base, '单席不可停止：在场席位不足 2，停止提议不能生效');
  if (state.config.minStopRound > 0 && round < state.config.minStopRound) return recordRejected(state, round, seat, 'propose_stop', base, `讨论还不够充分：前 ${state.config.minStopRound} 轮不能提议停止`);
  pushEvent(state, { round, type: 'propose_stop', actor: seat.id, status: 'open', ...base, proposedRound: round });
  return 'accepted';
}

async function applyEndorse(state: MeetingState, round: number, seat: Seat, a: Record<string, unknown>): Promise<ApplyResult> {
  const targetEvent = str(a.target_event).trim();
  const rejectE = (reason: string): ApplyResult => {
    pushEvent(state, { round, type: 'endorse', actor: seat.id, status: 'rejected', targetEvent, reason });
    return 'rejected';
  };
  if (!targetEvent) return rejectE('格式不完整：缺 target_event');
  const target = eventById(state, targetEvent);
  if (!target) return rejectE('目标不存在');
  if (target.type !== 'propose_stop' && target.type !== 'rule_proposal' && target.type !== 'invite' && target.type !== 'kick') return rejectE('该事件不可附议');
  if (target.status === 'queued') return rejectE('该规则提案仍在待议队列中，暂不可附议');
  const openStatus = (target.type === 'invite' || target.type === 'kick') ? 'pending' : 'open';
  if (target.status !== openStatus) {
    const lab: Record<string, string> = { propose_stop: '停止提议', rule_proposal: '规则提案', invite: '拉人提议', kick: '踢人提议' };
    const stMap: Record<string, string> = { effective: '生效', rejected: '被拒', lapsed: '失效', unprocessed: '未处理', applied: '生效' };
    return rejectE(`目标已${stMap[target.status] ?? target.status}，${lab[target.type]}不可附议`);
  }
  if (target.actor === seat.id) return rejectE('提议者不能附议自己的提议');
  if (endorsersOf(state, target.id).includes(seat.id)) return rejectE('重复附议');

  pushEvent(state, { round, type: 'endorse', actor: seat.id, status: 'recorded', targetEvent: target.id });
  const got = endorsersOf(state, target.id).length;

  if (target.type === 'propose_stop') {
    const required = stopEndorsementsRequired(state);
    if (got >= required) {
      target.status = 'effective';
      target.effectiveRound = round;
      target.requiredAtEffect = required;
      target.endorsersAtEffect = endorsersOf(state, target.id);
      terminate(state, 'stop_proposal', `停止提议 ${target.id} 生效：附议 ${got}/${required}`, `停止提议 ${target.id} 生效：附议 ${got}/${required}，终止并进入复盘。`);
    }
    return 'accepted';
  }

  if (target.type === 'rule_proposal') {
    const required = Number(target.thresholdAtOpen ?? 1);
    if (got >= required) applyRuleChange(state, target);
    return 'accepted';
  }

  if (target.type === 'invite') {
    const required = Number(target.thresholdAtOpen ?? 1);
    if (got < required) return 'accepted';
    const proposer = state.seats.find(s => s.id === target.actor && s.status === 'present');
    if (!proposer) {
      target.status = 'lapsed';
      target.lapseReason = '提议者已离开';
      return 'accepted';
    }
    target.endorsersAtEffect = endorsersOf(state, target.id);
    return applyInvite(state, round, proposer, { gap: target.gap, why_not_covered: target.whyNotCovered, suggested_model: target.suggestedModel ?? null }, target);
  }

  // 踢人投票达标后执行
  const required = Number(target.thresholdAtOpen ?? 1);
  if (got < required) return 'accepted';
  target.endorsersAtEffect = endorsersOf(state, target.id);
  return applyKickEffect(state, round, target);
}

async function applyCallTool(state: MeetingState, round: number, seat: Seat, a: Record<string, unknown>, toolRunner?: ToolRunner): Promise<ApplyResult> {
  const tool = str(a.tool).trim();
  const args = a.args && typeof a.args === 'object' && !Array.isArray(a.args) ? (a.args as Record<string, unknown>) : {};
  const rejectT = (reason: string): ApplyResult => recordRejected(state, round, seat, 'tool_call', { tool, argsSummary: truncate(JSON.stringify(args), 200) }, reason);
  if (!tool) return rejectT('格式不完整：缺 tool');
  const cap = TOOL_CAPS[tool];
  if (!cap) return rejectT('未知工具');
  if (!seat.capabilities[cap]) return rejectT(`能力未启用：${CAP_LABELS[cap]}默认关闭，需主席手动开启`);

  const callEv = pushEvent(state, { round, type: 'tool_call', actor: seat.id, status: 'applied', tool, argsSummary: truncate(JSON.stringify(args), 300), args });
  let output = '';
  try {
    output = toolRunner ? await toolRunner({ state, seat, tool, args }) : '（未配置工具执行器）';
  } catch (err) {
    output = `错误：${err instanceof Error ? err.message : String(err)}`;
  }
  pushEvent(state, { round, type: 'tool_result', actor: 'system', status: 'ok', forEvent: callEv.id, tool, output: truncate(String(output ?? ''), 4000) });
  return 'accepted';
}

function applyReadBoard(state: MeetingState, round: number, seat: Seat, a: Record<string, unknown>): ApplyResult {
  const rejectB = (reason: string): ApplyResult => {
    pushEvent(state, { round, type: 'rejected_action', actor: seat.id, status: 'rejected', actionType: 'read_board', raw: truncate(JSON.stringify(a), 200), reason });
    return 'rejected';
  };
  const ids = Array.isArray(a.ids) ? a.ids.map(x => str(x).trim()).filter(Boolean) : [];
  const before = str(a.before).trim();
  let picked: string[] = [];
  if (ids.length) {
    picked = ids.filter(id => eventById(state, id)).slice(0, RECENT_WINDOW);
  } else if (before) {
    const idx = state.events.findIndex(e => e.id === before);
    if (idx > 0) picked = state.events.slice(Math.max(0, idx - RECENT_WINDOW), idx).map(e => e.id);
  }
  if (!picked.length) return rejectB('未找到可翻看的留言（用 ids 或 before 指定）');
  seat.readSlip = { forRound: round + 1, events: picked };
  return 'accepted';
}

async function applyAction(state: MeetingState, round: number, seat: Seat, raw: unknown, toolRunner?: ToolRunner): Promise<ApplyResult> {
  if (state.termination) {
    recordUnprocessed(state, round, seat, raw);
    return 'unprocessed';
  }
  const a = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const type = str(a.type).trim();
  if (!type) {
    pushEvent(state, { round, type: 'rejected_action', actor: seat.id, status: 'rejected', actionType: '', raw: truncate(JSON.stringify(raw), 300), reason: '动作缺少 type' });
    return 'rejected';
  }
  if (!ACTION_TYPES.has(type)) {
    pushEvent(state, { round, type: 'rejected_action', actor: seat.id, status: 'rejected', actionType: type, raw: truncate(JSON.stringify(raw), 300), reason: `未知动作类型：${type}` });
    return 'rejected';
  }
  // 预算校验放在动作执行前（无尽模式不拦）
  if (!state.endless && overBudget(state)) {
    terminateBudget(state);
    recordUnprocessed(state, round, seat, raw);
    return 'unprocessed';
  }
  switch (type) {
    case 'speak': return applySpeak(state, round, seat, a);
    case 'invite': return applyInvite(state, round, seat, a);
    case 'kick': return applyKick(state, round, seat, a);
    case 'rule_proposal': return applyRuleProposal(state, round, seat, a);
    case 'ask_user': return applyAskUser(state, round, seat, a);
    case 'propose_stop': return applyProposeStop(state, round, seat, a);
    case 'endorse': return applyEndorse(state, round, seat, a);
    case 'call_tool': return applyCallTool(state, round, seat, a, toolRunner);
    case 'read_board': return applyReadBoard(state, round, seat, a);
    default: return 'rejected';
  }
}

export interface SettleOutcome {
  accepted: number;
  rejected: number;
  unprocessed: number;
  terminated: boolean;
}

/** 按提交顺序统一校验并落板；一旦终止，后续动作不再校验，记「未处理」 */
export async function settleSubmissions(state: MeetingState, round: number, subs: RoundSubmission[], toolRunner?: ToolRunner): Promise<SettleOutcome> {
  let accepted = 0;
  let rejected = 0;
  let unprocessed = 0;
  for (const sub of subs) {
    const seat = state.seats.find(s => s.id === sub.seatId);
    if (!seat || seat.status !== 'present') continue;
    for (const raw of sub.actions) {
      if (state.termination) {
        recordUnprocessed(state, round, seat, raw);
        unprocessed += 1;
        continue;
      }
      const res = await applyAction(state, round, seat, raw, toolRunner);
      if (res === 'accepted') accepted += 1;
      else if (res === 'rejected') rejected += 1;
      else unprocessed += 1;
    }
  }
  return { accepted, rejected, unprocessed, terminated: !!state.termination };
}

/**
 * 轮末收尾：未获附议的拉人提议失效；空轮判定与计数；按优先级检查终止条件。
 * 终止优先级：手动停止 > 预算耗尽 > 轮次上限 > （席位上限 / 停止提议 在结算中即时触发）> 连续空轮阈值
 */
export function finishRound(state: MeetingState, round: number, outcome: SettleOutcome, injected: boolean): void {
  // 注：挂起的拉人提议（拉人需附议）跨轮保持「待附议」，直到被附议、提议者离开或会议终止
  if (state.termination) return;

  // 空轮 = 本轮没有任何生效动作，且该轮没有用户注入。被拒提议不重置连续空轮计数。
  if (outcome.accepted === 0 && !injected) {
    state.emptyStreak += 1;
    pushEvent(state, {
      round, type: 'empty_round', actor: 'system', status: 'ok', streak: state.emptyStreak,
      text: `第 ${round} 轮：全员沉默，无有效动作。已记录，不重试、不催。`,
    });
  } else {
    state.emptyStreak = 0;
  }
  if (state.termination) return;

  if (state.endless) return; // 无尽模式：不自动结束（空轮 / 轮次 / 预算都不触发）
  const cfg = state.config;
  if (overTokenBudget(state)) { terminate(state, 'budget_tokens', `token 预算耗尽（${state.usage.total}/${cfg.tokenLimit}）`); return; }
  if (overTimeBudget(state)) { terminate(state, 'budget_time', `时间预算耗尽（${elapsedSec(state)}s/${cfg.timeLimitSec}s）`); return; }
  if (cfg.maxRounds !== null && round >= cfg.maxRounds) { terminate(state, 'round_limit', `轮次上限 ${round}/${cfg.maxRounds}`); return; }
  if (state.emptyStreak >= cfg.consecutiveEmptyThreshold) { terminate(state, 'empty_rounds', `连续空轮 ${state.emptyStreak}/${cfg.consecutiveEmptyThreshold}`); return; }
}

// ---------------- 场外主席 ----------------

export function queueChairReply(state: MeetingState, askEventId: string, text: string): { ok: boolean; error?: string } {
  if (state.phase !== 'running' || state.termination) return { ok: false, error: '会议未在进行中，回复不会注入' };
  const ask = eventById(state, askEventId);
  if (!ask || ask.type !== 'ask_user') return { ok: false, error: '找不到该用户留言' };
  if (ask.status !== 'pending' && ask.status !== 'expired') return { ok: false, error: `该留言当前状态为「${ask.status}」，不可回复` };
  const t = String(text ?? '').trim();
  if (!t) return { ok: false, error: '回复内容为空' };
  ask.status = 'replied';
  const item: ChairQueueItem = { id: `Q${Date.now().toString(36)}-${queueCounter++}`, kind: 'reply', text: truncate(t, 2000), to: 'all', replyTo: askEventId, createdAt: Date.now() };
  state.chairQueue.push(item);
  return { ok: true };
}

export function queueChairNote(state: MeetingState, text: string, to = 'all'): { ok: boolean; error?: string } {
  if (state.phase !== 'running' || state.termination) return { ok: false, error: '会议未在进行中，纸条不会注入' };
  const t = String(text ?? '').trim();
  if (!t) return { ok: false, error: '纸条内容为空' };
  const target = to && to !== 'all' ? to : 'all';
  if (target !== 'all' && !presentSeats(state).some(s => s.id === target)) return { ok: false, error: '目标席位不在场' };
  const item: ChairQueueItem = { id: `Q${Date.now().toString(36)}-${queueCounter++}`, kind: 'note', text: truncate(t, 2000), to: target, replyTo: null, createdAt: Date.now() };
  state.chairQueue.push(item);
  return { ok: true };
}

export function changeConfig(state: MeetingState, patch: Record<string, unknown>): { ok: boolean; error?: string; changes?: { key: string; from: unknown; to: unknown }[] } {
  if (state.phase === 'ended') return { ok: false, error: '会议已终止，硬边界不可再改' };
  const next: Record<string, unknown> = { ...(state.config as unknown as Record<string, unknown>) };
  const changes: { key: string; from: unknown; to: unknown }[] = [];
  for (const [key, rawVal] of Object.entries(patch)) {
    const spec = CONFIG_FIELDS[key as keyof HardConfig];
    if (!spec) return { ok: false, error: `未知硬边界字段：${key}` };
    let val: unknown = rawVal;
    if (spec.kind === 'half') {
      if (rawVal !== 'half') {
        if (rawVal === '' || rawVal === null) return { ok: false, error: `${spec.label} 需为 'half' 或整数` };
        val = Number(rawVal);
      }
    } else if (rawVal === null) {
      if (spec.kind !== 'int|null') return { ok: false, error: `${spec.label} 不能为空` };
    } else {
      if (rawVal === '' || typeof rawVal === 'boolean') return { ok: false, error: `${spec.label} 需为数字` };
      val = Number(rawVal);
    }
    const v = validateConfigField(key as keyof HardConfig, val);
    if (!v.ok) return { ok: false, error: v.error };
    const cur = (state.config as unknown as Record<string, unknown>)[key];
    if (val !== cur) {
      next[key] = val;
      changes.push({ key, from: cur, to: val });
    }
  }
  if (!changes.length) return { ok: true, changes: [] };
  state.config = next as unknown as HardConfig;
  pushEvent(state, {
    round: state.round, type: 'config_change', actor: 'chair', status: 'ok', changes,
    text: `硬边界变更：${changes.map(c => `${c.key} ${String(c.from)}→${String(c.to)}`).join('；')}（操作者：主席）`,
  });
  return { ok: true, changes };
}

export function setCapability(state: MeetingState, seatId: string, patch: Partial<SeatCapabilities>): { ok: boolean; error?: string; changes?: { key: string; from: boolean; to: boolean }[] } {
  if (state.phase === 'ended') return { ok: false, error: '会议已终止，能力不可再改' };
  const seat = presentSeats(state).find(s => s.id === seatId);
  if (!seat) return { ok: false, error: '席位不在场' };
  const incoming = Object.fromEntries(
    (Object.keys(patch) as (keyof SeatCapabilities)[]).filter(k => ['net', 'localTools', 'shell'].includes(k) && typeof patch[k] === 'boolean').map(k => [k, patch[k] as boolean]),
  );
  const merged: SeatCapabilities = { ...seat.capabilities, ...incoming };
  if (merged.shell && !merged.localTools) return { ok: false, error: '开启 shell 需先开启本地工具' };
  const changes: { key: string; from: boolean; to: boolean }[] = [];
  for (const key of ['net', 'localTools', 'shell'] as (keyof SeatCapabilities)[]) {
    if (merged[key] !== seat.capabilities[key]) {
      changes.push({ key, from: seat.capabilities[key], to: merged[key] });
      seat.capabilities[key] = merged[key];
    }
  }
  if (changes.length) {
    pushEvent(state, {
      round: state.round, type: 'capability_change', actor: 'chair', status: 'ok', seatId, changes,
      text: `能力变更：${seatId} ${changes.map(c => `${CAP_LABELS[c.key as keyof SeatCapabilities]}=${c.to ? '开' : '关'}`).join('，')}（操作者：主席）`,
    });
  }
  return { ok: true, changes };
}
