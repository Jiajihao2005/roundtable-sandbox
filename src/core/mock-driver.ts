// Mock 驱动：不用任何 key 就能看完整一局（演示 / 测试 / 回放）。
// 行为是按留言板状态确定性触发的，不伪装成真实模型。
import type { MeetingState, ModelDef, Seat } from './types.ts';
import type { DriverRequest, DriverResponse, ModelDriver } from './driver.ts';
import { presentSeats } from './engine.ts';

function speakText(state: MeetingState, seat: Seat, model: ModelDef, round: number, variant: number): string {
  const q = state.brief.question || state.brief.title || '这个议题';
  const tag = model.tags[0] ?? '观察';
  const idx = (round + variant + model.name.length) % 4;
  const lines = [
    `[${tag}] 关于「${q}」，我的角度是先拆清约束和验收口径，再谈方案——约束没定，讨论只会各说各话。`,
    `[${tag}] 我当一下反方：「${q}」现在说的都太顺了，边界条件和失败情形还没人拆，我来挑这个刺。`,
    `[${tag}] 顺着前面的说法补一点：「${q}」不能只看结论，得看代价——谁付出、谁兜底，这部分值得先落到纸面。`,
    `[${tag}] 我保留意见。「${q}」目前的说法像措辞上的合意，落地时 ${tag} 这一侧会最先出问题。`,
  ];
  return lines[idx];
}

export class MockDriver implements ModelDriver {
  name = 'mock';

  async complete(req: DriverRequest): Promise<DriverResponse> {
    const input = Math.ceil((req.prompt?.length ?? 0) / 4);
    if (!req.seat) {
      // 复盘：Mock 场景由代码生成确定性复盘
      return { text: '{}', usage: { input: 0, output: 0 } };
    }
    const { state, seat, model, round } = req;
    const present = presentSeats(state);
    const events = state.events;
    const actions: Record<string, unknown>[] = [];
    const isSeed = seat.id === 'S1';
    const endorsedByMe = (id: string) => events.some(e => e.type === 'endorse' && e.status === 'recorded' && e.actor === seat.id && e.targetEvent === id);
    const active = (e: { status: string }) => e.status !== 'rejected' && e.status !== 'unprocessed' && e.status !== 'lapsed';

    const openStop = events.find(e => e.type === 'propose_stop' && e.status === 'open');
    const openRule = events.find(e => e.type === 'rule_proposal' && e.status === 'open');
    const hasRule = events.some(e => e.type === 'rule_proposal' && active(e));
    const hasStop = events.some(e => e.type === 'propose_stop' && active(e));
    const hasAsk = events.some(e => e.type === 'ask_user' && active(e));
    const variant = seat.id.replace(/\D/g, '').length;

    if (openStop) {
      if (openStop.actor !== seat.id && !endorsedByMe(openStop.id)) {
        actions.push({ type: 'endorse', target_event: openStop.id });
      } else {
        actions.push({ type: 'speak', content: speakText(state, seat, model, round, variant) });
      }
    } else if (openRule) {
      if (openRule.actor !== seat.id && !endorsedByMe(openRule.id)) {
        actions.push({ type: 'endorse', target_event: openRule.id });
      }
      actions.push({ type: 'speak', content: speakText(state, seat, model, round, variant) });
    } else if (!hasStop) {
      if (isSeed && round === 2 && present.length === 1 && state.config.maxSeats > 1) {
        actions.push({
          type: 'invite',
          gap: '缺少专门质疑与风险评估的视角，需要有人专门挑刺',
          why_not_covered: `现在桌上只有我一个（${model.name}），自己审自己会有盲区`,
          suggested_model: null,
        });
      } else if (present.length === 1) {
        actions.push({ type: 'speak', content: speakText(state, seat, model, round, variant) });
      } else if (isSeed && round >= 3 && !hasAsk) {
        actions.push({ type: 'speak', content: speakText(state, seat, model, round, variant) });
        actions.push({
          type: 'ask_user',
          question: '本局的「必须交付」更看重速度还是完备？',
          why_only_user: '交付偏好和截止压力只有场外主席知道，席位只能猜',
        });
      } else if (!isSeed && !hasRule && seat.id === present[present.length - 1].id) {
        actions.push({ type: 'speak', content: speakText(state, seat, model, round, variant) });
        actions.push({ type: 'rule_proposal', rule: 'speakCooldown', change: 1, rationale: '避免同一席位连续两轮刷屏，给别的声音留空间' });
      } else if (round >= 5 && !events.some(e => e.type === 'propose_stop' && e.actor === seat.id)) {
        const refs = events.filter(e => e.type === 'speak' && e.status === 'ok').slice(-3).map(e => e.id);
        actions.push({
          type: 'propose_stop',
          reason: '主要观点都已摆出，继续讨论收益不大',
          claims: [{ text: '各方已把主要分歧摆明，可以进入复盘', refs }],
        });
      } else {
        actions.push({ type: 'speak', content: speakText(state, seat, model, round, variant) });
      }
    }
    if (!actions.length) actions.push({ type: 'speak', content: speakText(state, seat, model, round, variant) });

    const text = JSON.stringify({ actions });
    return { text, usage: { input, output: Math.ceil(text.length / 4) } };
  }
}
