// 一轮的执行流程：开始一轮 → 逐席调用模型（流式）→ 统一校验落板 → 轮末结算
import type { LiveDraft, MeetingState, RoundSubmission, ToolRunner } from './types.ts';
import { beginRound, finishRound, overBudget, settleSubmissions, terminateBudget, truncate } from './engine.ts';
import { buildSeatPrompt } from './prompts.ts';
import { parseActions, type ModelDriver } from './driver.ts';

export interface RunRoundResult {
  round: number;
  ended: boolean;
}

export async function runRound(state: MeetingState, driver: ModelDriver, toolRunner?: ToolRunner): Promise<RunRoundResult> {
  if (state.phase !== 'running' || state.termination) return { round: state.round, ended: state.phase === 'ended' };

  const { round, acting } = beginRound(state);
  const subs: RoundSubmission[] = [];
  if (!state.live) state.live = [];

  for (const seat of acting) {
    if (state.termination) break; // 手动停止可能发生在模型调用期间
    const model = state.pool.find(m => m.id === seat.modelId);
    if (!model) {
      subs.push({ seatId: seat.id, actions: [], parseError: true, error: `模型 ${seat.modelId} 不在模型池内` });
      continue;
    }
    const prompt = buildSeatPrompt(state, seat);
    if (seat.readSlip && seat.readSlip.forRound === round) seat.readSlip = undefined; // 翻页结果已交给该席位

    // 实时预览：这一席一开始等，就先挂一个「正在说…」的位；流式内容边来边长
    const live: LiveDraft = { round, seatId: seat.id, actions: [], pending: true, streaming: '', reasoning: '' };
    state.live.push(live);

    let text = '';
    let usage = { input: 0, output: 0 };
    let err: string | undefined;
    try {
      const res = await driver.complete({
        state, seat, model, round, prompt,
        onDelta: (content, reasoning) => {
          live.streaming = content;
          live.reasoning = reasoning ?? '';
        },
      });
      text = res.text ?? '';
      usage = res.usage ?? { input: 0, output: 0 };
      err = res.error;
    } catch (e) {
      err = e instanceof Error ? e.message : String(e);
    }

    state.usage.input += usage.input;
    state.usage.output += usage.output;
    state.usage.total = state.usage.input + state.usage.output;

    const parsed = parseActions(text);
    subs.push({ seatId: seat.id, actions: parsed.actions, parseError: parsed.error || undefined, raw: truncate(text, 2000), error: err });
    live.pending = false;
    live.actions = parsed.actions;
    live.text = truncate(text, 800);
    live.error = err;

    if (state.termination) break;
    if (!state.endless && overBudget(state)) {
      terminateBudget(state);
      if (state.termination) break;
    }
  }

  const outcome = await settleSubmissions(state, round, subs, toolRunner);
  state.live = [];
  const injected = state.events.some(e => e.type === 'chair_input' && e.round === round);
  finishRound(state, round, outcome, injected);

  state.roundLog.push({
    round,
    submissions: subs.map(s => ({ seatId: s.seatId, actionCount: s.actions.length, parseError: s.parseError, error: s.error, raw: s.raw })),
    injected,
    accepted: outcome.accepted,
    rejected: outcome.rejected,
    unprocessed: outcome.unprocessed,
    empty: outcome.accepted === 0 && !injected,
  });

  return { round, ended: !!state.termination };
}
