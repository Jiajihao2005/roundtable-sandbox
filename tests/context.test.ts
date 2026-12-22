import test from 'node:test';
import assert from 'node:assert/strict';
import { RULE_ANNOUNCEMENT, buildReviewerPrompt, buildSeatPrompt, renderBriefCard, renderRoster } from '../src/core/prompts.ts';
import { formatEvent } from '../src/core/format.ts';
import { ScriptDriver, mk, play } from './helpers.ts';

test('规则公告：第一人称直接对席位说话，不出现“达成共识就停止”之类预设结局', () => {
  assert.match(RULE_ANNOUNCEMENT, /^你现在在一张圆桌上，是其中一个在场席位。/);
  assert.ok(!/达成共识就(停止|结束)/.test(RULE_ANNOUNCEMENT));
  assert.ok(!/必须达成共识/.test(RULE_ANNOUNCEMENT));
  assert.match(RULE_ANNOUNCEMENT, /没有派活、没有点名、没有角色卡/);
  assert.match(RULE_ANNOUNCEMENT, /系统不会催/);
});

test('置顶文案：当前局只留题目；在场名单只留席位与能力', async () => {
  const s = mk();
  const brief = renderBriefCard(s);
  assert.match(brief, /^当前局\n\n题目：测试问题是什么？$/);
  assert.ok(!/局描述|必须交付|赌注|硬边界计数/.test(brief));
  const roster = renderRoster(s);
  assert.match(roster, /^在场名单\n\n席位 S1｜◆ Alpha（mock-alpha）｜能力：无｜初始席位$/);
  assert.ok(!/你是产品负责人|你的目标是/.test(roster + brief));
});

test('席位工作视图（第 1 轮）：规则公告 + 置顶 + 空留言提示 + 动作协议，没有继承包', async () => {
  const s = mk();
  const d = new ScriptDriver({});
  await play(s, d, 1);
  const p = d.prompts[0].prompt;
  assert.match(p, /【规则公告】（置顶）/);
  assert.match(p, /【当前局】/);
  assert.match(p, /【在场名单】/);
  assert.match(p, /尚无席位发言。等待席位自行行动；系统不会催。/);
  assert.match(p, /【本轮动作】/);
  assert.match(p, /"type":"propose_stop"/);
  assert.match(p, /你是席位 S1，绑定模型 Alpha（◆）。当前第 1 轮，在场 1 席（上限 6）：S1\(Alpha\)。/);
  assert.match(p, /你的能力：全关/); // 能力默认全关，要说清楚
  assert.match(p, /token：已用 0，本局不设上限。/);
  assert.ok(!p.includes('【你刚加入圆桌】'));
  assert.ok(!p.includes('call_tool')); // 默认零权限，不列工具动作
  assert.match(p, /模型池：mock-alpha（Alpha ◆ 标签：分析\/结构 家族：Mock-A）/);
});

test('新席位继承包：给摘要与索引，不灌全量；更早的原文不出现', async () => {
  const s = mk({ config: { maxRounds: 100, consecutiveEmptyThreshold: 10 } });
  const longSpeak = (n: number) => `第${n}轮发言 ` + '铺垫'.repeat(60) + `#尾部${n}#`;
  const d = new ScriptDriver({
    S1: (_st, _seat, round) => {
      const actions: unknown[] = [{ type: 'speak', content: longSpeak(round) }];
      if (round === 25) actions.push({ type: 'invite', gap: '需要质疑视角', why_not_covered: '只有我一个', suggested_model: 'mock-beta' });
      return actions;
    },
  });
  await play(s, d, 25);
  assert.equal(s.seats.length, 2);
  await play(s, d, 1); // 第 26 轮：S1 + 新席位 S2
  const p2 = d.prompts.find(x => x.seat === 'S2' && x.round === 26)!.prompt;
  assert.match(p2, /【你刚加入圆桌】（席位 S2，由 S1 拉入，第 26 轮开始行动）/);
  assert.match(p2, /拉你进来的理由：缺口=需要质疑视角；为什么现有席位覆盖不了=只有我一个/);
  assert.match(p2, /这是拉人者给出的缺口理由，不是给你的任命书/);
  assert.match(p2, /观点索引：/);
  assert.match(p2, /【前情提要】/);
  assert.match(p2, /【最近留言】（最近 20 条事件/);
  assert.match(p2, /完整历史可翻：用 read_board 动作/);
  assert.ok(!p2.includes('#尾部1#')); // 最早发言原文没有被灌进去
  assert.ok(p2.includes('#尾部25#')); // 最近 20 条里有
  // 老席位第 26 轮视图没有继承包
  const p1 = d.prompts.find(x => x.seat === 'S1' && x.round === 26)!.prompt;
  assert.ok(!p1.includes('【你刚加入圆桌】'));
  assert.ok(!p1.includes('#尾部1#'));
  assert.match(p1, /需要原文用 read_board 翻看/);
});

test('read_board：翻页结果下一轮随工作视图交给该席位，且只给一次', async () => {
  const s = mk();
  const d = new ScriptDriver({
    '1:S1': [{ type: 'read_board', ids: ['E1'] }],
    '2:S1': [{ type: 'speak', content: '看完了' }],
    '3:S1': [{ type: 'speak', content: '再说一句' }],
  });
  await play(s, d, 1);
  assert.deepEqual(s.seats[0].readSlip, { forRound: 2, events: ['E1'] });
  await play(s, d, 1); // 第 2 轮：翻页结果随工作视图交给该席位
  const p2 = d.prompts.find(x => x.round === 2)!.prompt;
  assert.match(p2, /【你翻到的旧留言】/);
  assert.match(p2, /\[E1\] \[系统\] 会议开始/);
  assert.equal(s.seats[0].readSlip, undefined);
  await play(s, d, 1);
  assert.equal(d.prompts.find(x => x.round === 3)!.prompt.includes('你翻到的旧留言'), false);
});

test('read_board：找不到留言记被拒；before 可以翻更早', async () => {
  const s = mk({ config: { maxRounds: 100, consecutiveEmptyThreshold: 10 } });
  const d = new ScriptDriver({
    S1: (_st, _seat, round) => (round === 1 ? [{ type: 'read_board', ids: ['E999'] }] : [{ type: 'speak', content: `r${round}` }]),
  });
  await play(s, d, 1);
  assert.equal(s.events.find(e => e.type === 'rejected_action')?.status, 'rejected');
  await play(s, d, 30);
  const beforeId = `E${s.nextSeq - 1}`;
  const d2 = new ScriptDriver({ S1: [{ type: 'read_board', before: beforeId }] });
  await play(s, d2, 1);
  assert.equal(s.seats[0].readSlip?.events.length, 20);
  const beforeSeq = Number(beforeId.slice(1));
  assert.equal(s.seats[0].readSlip?.events.at(-1), `E${beforeSeq - 1}`);
  assert.equal(s.seats[0].readSlip?.events[0], `E${beforeSeq - 20}`);
});

test('留言板事件一律第三人称渲染；轮次边界为分隔线', async () => {
  const s = mk();
  const d = new ScriptDriver({
    '1:S1': [{ type: 'speak', content: '你好' }, { type: 'invite', gap: 'g', why_not_covered: 'w', suggested_model: 'mock-beta' }],
  });
  await play(s, d, 1);
  const lines = s.events.map(e => formatEvent(e, s));
  assert.match(lines[1], /^— 第 1 轮开始。在场 1 席。 —$/);
  const sp = lines.find(l => /发言：你好/.test(l))!;
  assert.match(sp, /^\[E\d+\] \[席位 S1\] 发言：你好$/);
  assert.ok(!/^\[E\d+\] 你/.test(sp));
});

test('复盘提示词：完整留言板 + 回链要求 + 输出格式', async () => {
  const s = mk();
  const d = new ScriptDriver({ '1:S1': [{ type: 'speak', content: '观点X' }] });
  await play(s, d, 1);
  const p = buildReviewerPrompt(s);
  assert.match(p, /你是复盘智能体。你只读完整留言板，不改讨论/);
  assert.match(p, /观点X/);
  assert.match(p, /refs/);
  assert.match(p, /无事件 id 支撑的共识会被标为「未证实共识」/);
  assert.match(p, /"positions":\[\{"seat":"S1","text":"\.\.\.","refs":\["E3"\]\}\]/);
});
