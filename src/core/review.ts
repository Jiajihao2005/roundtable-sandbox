// 复盘：确定性统计由代码算；叙述由复盘模型写，但每条都必须回链到留言板事件 id，代码逐条校验。
import type { MeetingState, RefItem, ReviewReport, ReviewStopProposal } from './types.ts';
import { elapsedSec, endorsersOf, modelName, stopEndorsementsRequired, truncate } from './engine.ts';
import { formatEvent, ruleStatusLabel } from './format.ts';
import { buildReviewerPrompt } from './prompts.ts';
import { parseJsonLoose, type ModelDriver } from './driver.ts';

export function computeSameOrigin(state: MeetingState): ReviewReport['sameOrigin'] {
  const seatsByModel: Record<string, string[]> = {};
  for (const s of state.seats) (seatsByModel[s.modelId] ||= []).push(s.id);
  const sameModels = new Set(Object.keys(seatsByModel).filter(m => seatsByModel[m].length >= 2));
  const speaks = state.events.filter(e => e.type === 'speak' && e.status === 'ok');
  const seatModel = new Map(state.seats.map(s => [s.id, s.modelId] as [string, string]));
  const sameSpeaks = speaks.filter(e => sameModels.has(seatModel.get(e.actor) ?? ''));
  const byModel: Record<string, { seats: string[]; speaks: number }> = {};
  const seats: string[] = [];
  for (const m of sameModels) {
    byModel[m] = { seats: seatsByModel[m], speaks: speaks.filter(e => seatModel.get(e.actor) === m).length };
    seats.push(...seatsByModel[m]);
  }
  return {
    share: speaks.length ? sameSpeaks.length / speaks.length : 0,
    sameOriginSpeaks: sameSpeaks.length,
    totalSpeaks: speaks.length,
    seats,
    byModel,
  };
}

function joinTalk(texts: string[], max: number): string {
  const joined = texts.join(' / ');
  return truncate(joined, max);
}

export function buildDeterministicReview(state: MeetingState): ReviewReport {
  const participants = state.seats.map(s => ({
    seat: s.id,
    modelId: s.modelId,
    modelName: modelName(state, s.modelId),
    joinedRound: s.joinedRound,
    invitedBy: s.invitedBy,
    status: s.status,
    leftRound: s.kickedRound,
    kickedBy: s.kickedBy,
    kickReason: s.kickReason,
  }));

  const positions: ReviewReport['positions'] = [];
  for (const s of state.seats) {
    const speaks = state.events.filter(e => e.type === 'speak' && e.status === 'ok' && e.actor === s.id);
    if (!speaks.length) continue;
    positions.push({
      seat: s.id,
      modelName: modelName(state, s.modelId),
      text: joinTalk(speaks.map(e => truncate(String(e.content ?? '').replace(/\s+/g, ' '), 140)), 320),
      refs: speaks.map(e => e.id),
      verified: true,
    });
  }

  const validIds = new Set(state.events.map(e => e.id));
  const consensus: RefItem[] = [];
  for (const ev of state.events) {
    if (ev.type !== 'propose_stop' || ev.status !== 'effective') continue;
    const claims = Array.isArray(ev.claims) ? (ev.claims as { text: string; refs: string[] }[]) : [];
    for (const c of claims) {
      const refs = Array.isArray(c.refs) ? c.refs : [];
      const ok = refs.length > 0 && refs.every(r => validIds.has(r));
      consensus.push({ text: c.text, refs, verified: ok, note: ok ? undefined : '未证实共识（无有效事件回链）' });
    }
  }

  const timeline: ReviewReport['timeline'] = [];
  for (const e of state.events) {
    if (e.type === 'seat_joined') timeline.push({ round: e.round, text: `${e.seatId} 加入（${e.modelName}，由 ${e.by} 拉入）`, refs: [e.id], verified: true });
    else if (e.type === 'seat_left') timeline.push({ round: e.round, text: `${e.seatId} 被 ${e.by} 踢出：${truncate(String(e.kickReason ?? ''), 60)}`, refs: [e.id], verified: true });
    else if (e.type === 'rule_effective') timeline.push({ round: e.round, text: String(e.text ?? ''), refs: [e.id], verified: true });
    else if (e.type === 'chair_input') timeline.push({ round: e.round, text: `主席输入：${truncate(String(e.text ?? ''), 60)}`, refs: [e.id], verified: true });
    else if (e.type === 'system_terminate') timeline.push({ round: e.round, text: String(e.text ?? ''), refs: [e.id], verified: true });
  }

  const ruleEvolution = state.events
    .filter(e => e.type === 'rule_proposal')
    .map(e => ({ eventId: e.id, round: e.round, text: `${e.actor} 提议 ${String(e.rule)}=${String(e.change)} → ${ruleStatusLabel(e.status, String(e.reason ?? ''))}（${truncate(String(e.rationale ?? ''), 80)}）` }));

  const stopProposals: ReviewStopProposal[] = state.events
    .filter(e => e.type === 'propose_stop')
    .map(e => {
      const ds = e.status === 'open' || e.status === 'lapsed' ? stopEndorsementsRequired(state) : null;
      const req = typeof e.requiredAtEffect === 'number' ? (e.requiredAtEffect as number) : (ds !== null && Number.isFinite(ds) ? ds : null);
      return {
        eventId: e.id,
        proposer: e.actor,
        reason: String(e.stopReason ?? ''),
        claims: Array.isArray(e.claims) ? (e.claims as { text: string; refs: string[] }[]) : [],
        endorsers: endorsersOf(state, e.id),
        required: req,
        status: e.status,
      };
    });

  const endorsements = state.events
    .filter(e => e.type === 'endorse')
    .map(e => ({ eventId: e.id, actor: e.actor, target: String(e.targetEvent ?? ''), status: e.status, round: e.round, reason: e.reason ? String(e.reason) : undefined }));

  const chairInputs = state.events
    .filter(e => e.type === 'chair_input')
    .map(e => ({ eventId: e.id, round: e.round, to: String(e.to ?? 'all'), text: String(e.text ?? ''), replyTo: e.replyTo ? String(e.replyTo) : null }));

  const userQuestions = state.events
    .filter(e => e.type === 'ask_user' && e.status !== 'rejected' && e.status !== 'unprocessed')
    .map(e => {
      const replyEv = state.events.find(c => c.type === 'chair_input' && c.replyTo === e.id);
      return {
        eventId: e.id, seat: e.actor, question: String(e.question ?? ''), whyOnlyUser: String(e.whyOnlyUser ?? ''),
        status: e.status, reply: replyEv ? String(replyEv.text ?? '') : undefined, round: e.round,
      };
    });

  const unresolved = state.events
    .filter(e => e.type === 'ask_user' && (e.status === 'expired' || e.status === 'pending'))
    .map(e => ({ eventId: e.id, seat: e.actor, question: String(e.question ?? '') }));

  const rejectedProposals = state.events
    .filter(e => e.status === 'rejected')
    .map(e => ({ eventId: e.id, actor: e.actor, type: e.type, reason: String(e.reason ?? ''), original: formatEvent(e, state) }));

  const emptyRounds = state.events
    .filter(e => e.type === 'empty_round')
    .map(e => ({ round: e.round, eventId: e.id, streak: typeof e.streak === 'number' ? e.streak : 0 }));

  const unprocessed = state.events.filter(e => e.status === 'unprocessed').length;

  return {
    generatedAt: new Date().toISOString(),
    generatedBy: 'deterministic',
    topic: { ...state.brief },
    positions,
    disagreements: [],
    consensus,
    risks: [],
    timeline,
    participants,
    ruleEvolution,
    stopProposals,
    endorsements,
    userQuestions,
    chairInputs,
    unresolved,
    rejectedProposals,
    emptyRounds,
    sameOrigin: computeSameOrigin(state),
    usage: { meeting: { ...state.usage }, review: null, elapsedSec: elapsedSec(state), rounds: state.round, termination: state.termination ? { ...state.termination } : null },
    verification: { refsChecked: 0, invalidRefs: [], unverifiedClaims: consensus.filter(c => !c.verified).length },
    notes: [
      '确定性复盘：参与名单、时间线、规则演化、停止提议、被拒提议、空轮、同源统计均由代码从留言板事件计算；观点为各席位有效发言原文摘录。',
      ...(unprocessed ? [`另有 ${unprocessed} 条动作因终止后在同轮提交，记为「未处理」。`] : []),
    ],
  };
}

interface VerifyAcc {
  refsChecked: number;
  invalidRefs: { where: string; ref: string }[];
}

function verifyRefs(validIds: Set<string>, refs: string[], where: string, acc: VerifyAcc): { ok: boolean; invalid: string[] } {
  const invalid = refs.filter(r => !/^E\d+$/.test(r) || !validIds.has(r));
  acc.refsChecked += refs.length;
  for (const r of invalid) acc.invalidRefs.push({ where, ref: r });
  return { ok: refs.length > 0 && invalid.length === 0, invalid };
}

function verifyRefList(raw: unknown, where: string, validIds: Set<string>, acc: VerifyAcc, emptyNote: string): RefItem[] {
  if (!Array.isArray(raw)) return [];
  const out: RefItem[] = [];
  raw.forEach((item, i) => {
    if (!item || typeof item !== 'object') return;
    const it = item as Record<string, unknown>;
    const text = String(it.text ?? '').trim();
    if (!text) return;
    const refs = Array.isArray(it.refs) ? it.refs.map(x => String(x).trim()).filter(Boolean) : [];
    const { ok, invalid } = verifyRefs(validIds, refs, `${where}[${i}]`, acc);
    let note: string | undefined;
    if (!refs.length) note = emptyNote;
    else if (invalid.length) note = `含无效引用：${invalid.join(', ')}`;
    out.push({ text: truncate(text, 600), refs, verified: ok, note });
  });
  return out;
}

export function mergeModelReview(state: MeetingState, base: ReviewReport, rawObj: unknown): ReviewReport {
  const parsed = rawObj && typeof rawObj === 'object' ? (rawObj as Record<string, unknown>) : {};
  const validIds = new Set(state.events.map(e => e.id));
  const acc: VerifyAcc = { refsChecked: 0, invalidRefs: [] };

  const disagreements = verifyRefList(parsed.disagreements, 'disagreements', validIds, acc, '无回链（未证实）');
  const consensusRaw = Array.isArray(parsed.consensus) ? verifyRefList(parsed.consensus, 'consensus', validIds, acc, '未证实共识（无事件回链）') : null;
  const consensus = consensusRaw ?? base.consensus;
  const risks = verifyRefList(parsed.risks, 'risks', validIds, acc, '无回链（未证实）');

  const positions: ReviewReport['positions'] = [];
  if (Array.isArray(parsed.positions)) {
    parsed.positions.forEach((p, i) => {
      if (!p || typeof p !== 'object') return;
      const it = p as Record<string, unknown>;
      const text = String(it.text ?? '').trim();
      if (!text) return;
      const refs = Array.isArray(it.refs) ? it.refs.map(x => String(x).trim()).filter(Boolean) : [];
      const { ok } = verifyRefs(validIds, refs, `positions[${i}]`, acc);
      positions.push({ seat: String(it.seat ?? '').trim() || '?', text: truncate(text, 600), refs, verified: ok });
    });
  }

  const timeline = [...base.timeline];
  if (Array.isArray(parsed.timeline)) {
    parsed.timeline.forEach((t, i) => {
      if (!t || typeof t !== 'object') return;
      const it = t as Record<string, unknown>;
      const text = String(it.text ?? '').trim();
      if (!text) return;
      const refs = Array.isArray(it.refs) ? it.refs.map(x => String(x).trim()).filter(Boolean) : [];
      const { ok } = verifyRefs(validIds, refs, `timeline[${i}]`, acc);
      timeline.push({ round: typeof it.round === 'number' ? it.round : undefined, text: truncate(text, 400), refs, verified: ok });
    });
  }

  const unverifiedClaims = consensus.filter(c => !c.verified).length;
  const notes = [...base.notes, '复盘模型已接入：观点、分歧、共识、风险由复盘模型生成，引用已由代码逐条校验（示例：无 id 或 id 不存在会被标记）。'];

  return {
    ...base,
    generatedAt: new Date().toISOString(),
    generatedBy: 'model',
    positions: positions.length ? positions : base.positions,
    disagreements,
    consensus,
    risks,
    timeline,
    verification: { refsChecked: acc.refsChecked, invalidRefs: acc.invalidRefs, unverifiedClaims },
    notes,
  };
}

/** 复盘消耗另列，不混进会议预算 */
export async function runReview(state: MeetingState, driver: ModelDriver | null): Promise<void> {
  if (!state.termination) return;
  const base = buildDeterministicReview(state);
  state.review = base;
  if (!driver) {
    state.reviewUsage = { input: 0, output: 0, total: 0 };
    return;
  }
  const reviewerModel = (state.reviewModelId ? state.pool.find(m => m.id === state.reviewModelId) : undefined)
    ?? state.pool.find(m => m.id === state.seats[0]?.modelId)
    ?? state.pool[0];
  if (!reviewerModel) return;
  try {
    const res = await driver.complete({ state, seat: null, model: reviewerModel, round: state.round, prompt: buildReviewerPrompt(state), maxTokens: 6000 });
    const u = { input: res.usage?.input ?? 0, output: res.usage?.output ?? 0 };
    state.reviewUsage = { ...u, total: u.input + u.output };
    const parsed = parseJsonLoose(res.text);
    if (parsed && typeof parsed === 'object') {
      state.review = mergeModelReview(state, base, parsed);
      state.review.reviewedBy = { modelId: reviewerModel.id, modelName: reviewerModel.name };
      state.review.usage.review = { ...state.reviewUsage };
    } else {
      base.notes.push('复盘模型输出无法解析，已回退为确定性复盘。');
      state.review.usage.review = { ...state.reviewUsage };
    }
  } catch (e) {
    base.notes.push(`复盘模型调用失败：${e instanceof Error ? e.message : String(e)}；已回退为确定性复盘。`);
    state.reviewUsage = { input: 0, output: 0, total: 0 };
    state.review.usage.review = { ...state.reviewUsage };
  }
}
