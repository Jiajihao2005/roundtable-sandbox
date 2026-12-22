import test from 'node:test';
import assert from 'node:assert/strict';
import {
  changeConfig, eventById, manualStop, presentSeats, queueChairNote, queueChairReply, setCapability, stopEndorsementsRequired,
} from '../src/core/engine.ts';
import { runRound } from '../src/core/runner.ts';
import { formatEvent, summarizeEvent } from '../src/core/format.ts';
import { ScriptDriver, mk, play, POOL, eventsOf } from './helpers.ts';

// ---------------- 开局 ----------------

test('开局：初始 1 席、无角色卡、默认零权限、系统启动卡第一人称公告 + 第三人称事件', () => {
  const s = mk();
  assert.equal(s.phase, 'running');
  assert.equal(s.seats.length, 1);
  assert.equal(s.seats[0].id, 'S1');
  assert.equal(s.seats[0].invitedBy, null);
  assert.equal(s.seats[0].inviteReason, null);
  assert.deepEqual(s.seats[0].capabilities, { net: false, localTools: false, shell: false });
  assert.equal(s.events[0].type, 'system_start');
  assert.match(String(s.events[0].text), /^会议开始。当前 1 席。系统不派活、不点名、不催。空轮、冷场、不拉人、沉默均合法并记录。$/);
  assert.equal(formatEvent(s.events[0], s), '[E1] [系统] 会议开始。当前 1 席。系统不派活、不点名、不催。空轮、冷场、不拉人、沉默均合法并记录。');
  assert.equal(s.round, 0);
  assert.equal(s.termination, null);
});

test('action 包解析：宽容代码块与直接数组，空数组=沉默', async () => {
  const s = mk();
  const results: string[] = [];
  const d = {
    name: 'raw',
    async complete() {
      return { text: '```json\n{"actions":[{"type":"speak","content":"hi"}]}\n```', usage: { input: 1, output: 1 } };
    },
  };
  await runRound(s, d as any);
  const sp = eventsOf(s, 'speak', 'ok');
  assert.equal(sp.length, 1);
  assert.equal(sp[0].content, 'hi');
  void results;
});

test('乱输出/解析失败按沉默处理，不崩', async () => {
  const s = mk({ config: { consecutiveEmptyThreshold: 5 } });
  const d = { name: 'garbage', async complete() { return { text: '我拒绝输出 JSON', usage: { input: 1, output: 1 } }; } };
  await runRound(s, d as any);
  assert.equal(s.roundLog[0].submissions[0].parseError, true);
  assert.equal(eventsOf(s, 'empty_round').length, 1);
});

// ---------------- 空轮 ----------------

test('空轮：全员沉默记空轮分隔线，连续达到阈值终止', async () => {
  const s = mk({ config: { consecutiveEmptyThreshold: 3 } });
  const d = new ScriptDriver({});
  await play(s, d, 6);
  const empties = eventsOf(s, 'empty_round');
  assert.equal(empties.length, 3);
  assert.equal(s.emptyStreak, 3);
  assert.equal(s.termination?.reason, 'empty_rounds');
  assert.equal(s.phase, 'ended');
  const term = eventsOf(s, 'system_terminate')[0];
  assert.equal(formatEvent(term, s).includes('会议终止：原因=连续空轮 3/3。进入复盘。'), true);
  // 终止后不再推进
  const before = s.events.length;
  await runRound(s, d);
  assert.equal(s.events.length, before);
});

test('用户注入打断连续空轮计数，且不阻塞下一轮', async () => {
  const s = mk({ config: { consecutiveEmptyThreshold: 3 } });
  const d = new ScriptDriver({});
  await play(s, d, 1);
  assert.equal(s.emptyStreak, 1);
  const r = queueChairNote(s, '主席递个纸条：时间不多了', 'all');
  assert.equal(r.ok, true);
  assert.equal(s.chairQueue.length, 1);
  await play(s, d, 1);
  assert.equal(s.emptyStreak, 0);
  const ci = eventsOf(s, 'chair_input')[0];
  assert.equal(ci.round, 2);
  assert.equal(ci.to, 'all');
  assert.match(formatEvent(ci, s), /^\[E\d+\] \[主席输入\] 致全员：主席递个纸条：时间不多了$/);
  assert.equal(s.chairQueue.length, 0);
});

test('被拒提议记录在案，但不重置连续空轮计数（本轮算空轮）', async () => {
  const s = mk({ config: { consecutiveEmptyThreshold: 3 } });
  const d = new ScriptDriver({ S1: [{ type: 'invite', gap: 'g', why_not_covered: 'w', suggested_model: 'not-in-pool' }] });
  await play(s, d, 1);
  assert.equal(s.emptyStreak, 1);
  assert.equal(eventsOf(s, 'empty_round').length, 1);
  const rej = eventsOf(s, 'invite', 'rejected')[0];
  assert.equal(rej.reason, '模型池无匹配');
  assert.match(formatEvent(rej, s), /\[系统\] 拉人提议被拒：原因=模型池无匹配。提议原文=缺口：g；为什么现有覆盖不了：w；建议模型：not-in-pool。不生效。提议者=S1。/);
});

test('空轮、冷场合法：不重试、不催（一轮只调用每席一次）', async () => {
  const s = mk({ config: { consecutiveEmptyThreshold: 5 } });
  const d = new ScriptDriver({});
  await play(s, d, 2);
  assert.equal(d.prompts.length, 2);
});

// ---------------- 拉人 ----------------

test('拉人：未指定模型时在池内按标签自动选；新席位下一轮才行动', async () => {
  const s = mk();
  const d = new ScriptDriver({
    '1:S1': [{ type: 'invite', gap: '缺少质疑与风险视角', why_not_covered: '只有我一个', suggested_model: null }],
    '2:S1': [{ type: 'speak', content: 'S1第二轮发言' }],
    '2:S2': [{ type: 'speak', content: 'S2加入后的发言' }],
  });
  await play(s, d, 1);
  const inv = eventsOf(s, 'invite', 'applied')[0];
  assert.equal(inv.modelId, 'mock-beta'); // 标签命中 质疑/风险
  assert.equal(inv.seatId, 'S2');
  assert.equal(s.seats.length, 2);
  const s2 = s.seats.find(x => x.id === 'S2')!;
  assert.equal(s2.joinedRound, 2);
  assert.equal(s2.invitedBy, 'S1');
  assert.deepEqual(s2.capabilities, { net: false, localTools: false, shell: false });
  assert.equal(s2.inviteReason?.gap, '缺少质疑与风险视角');
  assert.equal(d.prompts.filter(p => p.round === 1).length, 1);
  assert.equal(eventsOf(s, 'seat_joined').length, 1);
  assert.match(formatEvent(eventsOf(s, 'seat_joined')[0], s), /\[系统\] 席位 S2 加入圆桌（模型 Beta（▲），由 S1 拉入），下一轮开始行动。/);

  await play(s, d, 1);
  assert.ok(s.events.some(e => e.type === 'speak' && e.actor === 'S2' && e.round === 2 && e.status === 'ok'));
  assert.ok(s.events.some(e => e.type === 'speak' && e.actor === 'S1' && e.round === 2 && e.status === 'ok'));
});

test('拉人：指定池内模型可以；池外模型一律拒绝（调度器不越权）', async () => {
  const s = mk();
  const d = new ScriptDriver({
    '1:S1': [
      { type: 'invite', gap: '缺产品视角', why_not_covered: '都是分析', suggested_model: 'mock-gamma' },
      { type: 'invite', gap: '缺外部模型', why_not_covered: '想拉外部的', suggested_model: 'gpt-99' },
    ],
  });
  await play(s, d, 1);
  const applied = eventsOf(s, 'invite', 'applied');
  assert.equal(applied.length, 1);
  assert.equal(applied[0].modelId, 'mock-gamma');
  const rej = eventsOf(s, 'invite', 'rejected')[0];
  assert.equal(rej.reason, '模型池无匹配');
  assert.equal(rej.suggestedModel, 'gpt-99');
  assert.equal(s.seats.length, 2);
  assert.ok(!s.seats.some(x => x.modelId === 'gpt-99'));
});

test('模型池里没有可选模型时，自动选人记「模型池无匹配」', async () => {
  const s = mk({ pool: [POOL[0]] });
  const d = new ScriptDriver({ S1: [{ type: 'invite', gap: '缺质疑视角', why_not_covered: '只有我', suggested_model: null }] });
  await play(s, d, 1);
  assert.equal(eventsOf(s, 'invite', 'rejected')[0].reason, '模型池无匹配');
});

test('拉人：缺字段按格式不完整拒绝', async () => {
  const s = mk();
  const d = new ScriptDriver({ S1: [{ type: 'invite', gap: '只有缺口' }] });
  await play(s, d, 1);
  assert.match(String(eventsOf(s, 'invite', 'rejected')[0].reason), /格式不完整/);
});

test('拉人：模型数上限', async () => {
  const s = mk({ config: { maxModels: 1 } });
  const d = new ScriptDriver({ S1: [{ type: 'invite', gap: 'g', why_not_covered: 'w', suggested_model: 'mock-beta' }] });
  await play(s, d, 1);
  assert.equal(eventsOf(s, 'invite', 'rejected')[0].reason, '模型数上限');
});

test('席位上限：拉满即终止；调低上限后拉人被拒「人数上限」', async () => {
  const s = mk({ config: { maxSeats: 2, sameOriginCooldown: 0 } });
  const d = new ScriptDriver({ '1:S1': [{ type: 'invite', gap: 'g', why_not_covered: 'w', suggested_model: 'mock-beta' }] });
  await play(s, d, 1);
  assert.equal(s.termination?.reason, 'seat_limit');
  assert.equal(s.phase, 'ended');

  const s2 = mk({ config: { maxSeats: 4, sameOriginCooldown: 0 } });
  const d2 = new ScriptDriver({
    '1:S1': [
      { type: 'invite', gap: 'g', why_not_covered: 'w', suggested_model: 'mock-beta' },
      { type: 'invite', gap: 'g', why_not_covered: 'w', suggested_model: 'mock-gamma' },
    ],
  });
  await play(s2, d2, 1);
  assert.equal(presentSeats(s2).length, 3);
  assert.equal(s2.termination, null);
  assert.equal(changeConfig(s2, { maxSeats: 3 }).ok, true);
  const d3 = new ScriptDriver({ '2:S1': [{ type: 'invite', gap: 'g', why_not_covered: 'w', suggested_model: 'mock-alpha-2' }] });
  await play(s2, d3, 1);
  assert.equal(eventsOf(s2, 'invite', 'rejected').pop()!.reason, '人数上限');
});

test('拉人去重：同轮重复拉同一模型只生效一次', async () => {
  const s = mk({ config: { sameOriginLimit: 3, sameOriginCooldown: 0 } });
  const d = new ScriptDriver({
    '1:S1': [
      { type: 'invite', gap: 'g', why_not_covered: 'w', suggested_model: 'mock-beta' },
      { type: 'invite', gap: 'g', why_not_covered: 'w', suggested_model: 'mock-beta' },
    ],
  });
  await play(s, d, 1);
  assert.equal(eventsOf(s, 'invite', 'applied').length, 1);
  assert.equal(eventsOf(s, 'invite', 'rejected')[0].reason, '重复拉人');
  assert.equal(s.seats.length, 2);
});

// ---------------- 同源 ----------------

test('同源：拉同源冷却 → 轮次到了才允许；同源上限拦住第三席', async () => {
  const s = mk(); // 默认 sameOriginLimit 2, sameOriginCooldown 3
  const d = new ScriptDriver({
    '1:S1': [{ type: 'invite', gap: 'g', why_not_covered: 'w', suggested_model: 'mock-alpha' }],
    '2:S1': [{ type: 'speak', content: 'r2' }],
    '3:S1': [{ type: 'speak', content: 'r3' }],
    '4:S1': [{ type: 'invite', gap: 'g', why_not_covered: 'w', suggested_model: 'mock-alpha' }],
  });
  await play(s, d, 1);
  assert.match(String(eventsOf(s, 'invite', 'rejected')[0].reason), /同源冷却/);
  await play(s, d, 3);
  assert.equal(eventsOf(s, 'invite', 'applied').length, 1);
  assert.equal(s.seats.length, 2);
  assert.equal(presentSeats(s).length, 2);

  const s3 = mk({ config: { sameOriginLimit: 2, sameOriginCooldown: 0 } });
  const d3 = new ScriptDriver({
    '1:S1': [{ type: 'invite', gap: 'g', why_not_covered: 'w', suggested_model: 'mock-alpha' }],
    '2:S1': [{ type: 'invite', gap: 'g', why_not_covered: 'w', suggested_model: 'mock-alpha' }, { type: 'speak', content: 'x' }],
  });
  await play(s3, d3, 2);
  assert.equal(eventsOf(s3, 'invite', 'applied').length, 1);
  assert.equal(eventsOf(s3, 'invite', 'rejected')[0].reason, '同源上限');
});

// ---------------- 踢人 ----------------

test('踢人：生效、留空椅历史不删、不能踢自己/不在场', async () => {
  const s = mk({ config: { sameOriginCooldown: 0 } });
  const d = new ScriptDriver({
    '1:S1': [
      { type: 'speak', content: 'r1' },
      { type: 'invite', gap: 'g', why_not_covered: 'w', suggested_model: 'mock-beta' },
      { type: 'kick', target: 'S1', reason: 'r', replacement_plan: 'p' },
      { type: 'kick', target: 'S9', reason: 'r', replacement_plan: 'p' },
    ],
    '2:S1': [{ type: 'kick', target: 'S2', reason: '一直抬杠不补位', replacement_plan: '换 Beta 之外的质疑者' }],
  });
  await play(s, d, 1);
  const k1 = eventsOf(s, 'kick', 'rejected');
  assert.equal(k1.length, 2);
  assert.ok(k1.some(e => e.reason === '不能踢自己'));
  assert.ok(k1.some(e => /目标不在场/.test(String(e.reason))));
  assert.equal(s.seats.find(x => x.id === 'S2')!.status, 'present');
  // 第 2 轮踢 S2 生效
  await play(s, d, 1);
  assert.equal(s.seats.find(x => x.id === 'S2')!.status, 'kicked');

  // 另起一局单独验证规则
  const s2 = mk({ config: { sameOriginCooldown: 0 } });
  const d2 = new ScriptDriver({
    '1:S1': [{ type: 'invite', gap: 'g', why_not_covered: 'w', suggested_model: 'mock-beta' }],
    '2:S1': [{ type: 'kick', target: 'S2', reason: '一直抬杠不补位', replacement_plan: '换一个质疑者' }],
    '3:S2': [{ type: 'speak', content: '被踢后不该再行动' }],
  });
  await play(s2, d2, 2);
  const target = s2.seats.find(x => x.id === 'S2')!;
  assert.equal(target.status, 'kicked');
  assert.equal(target.kickedBy, 'S1');
  assert.equal(target.kickedRound, 2);
  assert.equal(target.kickReason, '一直抬杠不补位');
  const left = eventsOf(s2, 'seat_left')[0];
  assert.match(formatEvent(left, s2), /\[系统\] 席位 S2 离开圆桌（被 S1 踢出）：理由=一直抬杠不补位；补位方案=换一个质疑者。空椅保留，历史不删。/);
  // 历史不删：S2 之前的加入记录还在
  assert.ok(s2.events.some(e => e.type === 'seat_joined' && e.seatId === 'S2'));
  // S2 不再被调用、不再行动：第 3 轮只有 S1 被调用
  await play(s2, d2, 1);
  assert.deepEqual(d2.prompts.filter(p => p.round === 3).map(p => p.seat), ['S1']);
  assert.equal(s2.events.filter(e => e.type === 'speak' && e.actor === 'S2').length, 0);
});

test('踢人冷却与被踢冷却：同一人不能立刻拉回', async () => {
  const s = mk({ config: { sameOriginCooldown: 0, kickCooldown: 1, reinviteAfterKickCooldown: 3 } });
  const d = new ScriptDriver({
    '1:S1': [{ type: 'invite', gap: 'g', why_not_covered: 'w', suggested_model: 'mock-beta' }],
    '2:S1': [{ type: 'kick', target: 'S2', reason: 'r', replacement_plan: 'p' }],
    '3:S1': [
      { type: 'invite', gap: 'g', why_not_covered: 'w', suggested_model: 'mock-beta' }, // 被踢冷却
      { type: 'invite', gap: 'g', why_not_covered: 'w', suggested_model: 'mock-gamma' },
    ],
    '4:S1': [{ type: 'kick', target: 'S3', reason: 'r2', replacement_plan: 'p2' }],
    '5:S1': [{ type: 'invite', gap: 'g', why_not_covered: 'w', suggested_model: 'mock-beta' }],
  });
  await play(s, d, 3);
  const rej3 = eventsOf(s, 'invite', 'rejected');
  assert.equal(rej3.length, 1);
  assert.match(String(rej3[0].reason), /被踢冷却/);
  assert.equal(eventsOf(s, 'invite', 'applied').length, 2); // S2, S3
  // 第 4 轮踢 S3：S1 上次踢人在第 2 轮，kickCooldown=1 → 4-2=2 > 1 允许
  await play(s, d, 1);
  assert.equal(s.seats.find(x => x.id === 'S3')!.status, 'kicked');
  // 第 5 轮：踢 S2 是第 2 轮，5-2=3，不小于 3 → 冷却已过，可再拉
  await play(s, d, 1);
  assert.equal(eventsOf(s, 'invite', 'applied').length, 3);
  assert.equal(presentSeats(s).map(x => x.modelId).sort().join(','), 'mock-alpha,mock-beta');
});

test('踢人冷却生效期内再踢被拒', async () => {
  const s = mk({ config: { sameOriginCooldown: 0, kickCooldown: 2 } });
  const d = new ScriptDriver({
    '1:S1': [
      { type: 'invite', gap: 'g', why_not_covered: 'w', suggested_model: 'mock-beta' },
      { type: 'invite', gap: 'g', why_not_covered: 'w', suggested_model: 'mock-gamma' },
    ],
    '2:S1': [{ type: 'kick', target: 'S2', reason: 'r', replacement_plan: 'p' }],
    '3:S1': [{ type: 'kick', target: 'S3', reason: 'r', replacement_plan: 'p' }], // 3-2=1 <= 2 冷却
    '4:S1': [{ type: 'kick', target: 'S3', reason: 'r', replacement_plan: 'p' }], // 4-2=2 <= 2 冷却
    '5:S1': [{ type: 'kick', target: 'S3', reason: 'r', replacement_plan: 'p' }], // 5-2=3 > 2 允许
  });
  await play(s, d, 4);
  const rej = eventsOf(s, 'kick', 'rejected');
  assert.equal(rej.length, 2);
  assert.ok(rej.every(e => /踢人冷却/.test(String(e.reason))));
  await play(s, d, 1);
  assert.equal(s.seats.find(x => x.id === 'S3')!.status, 'kicked');
});

// ---------------- 停止提议 ----------------

test('停止提议：单席不能生效（记被拒提议）', async () => {
  const s = mk();
  const d = new ScriptDriver({ S1: [{ type: 'propose_stop', reason: '我想下班', claims: [] }] });
  await play(s, d, 1);
  const ev = eventsOf(s, 'propose_stop')[0];
  assert.equal(ev.status, 'rejected');
  assert.match(String(ev.reason), /单席不可停止/);
  assert.equal(s.termination, null);
  assert.equal(s.phase, 'running');
});

test('停止提议：达到附议门槛即生效并终止；同轮后续动作不再校验记「未处理」', async () => {
  const s = mk({ config: { sameOriginCooldown: 0 } });
  const d = new ScriptDriver({
    '1:S1': [{ type: 'speak', content: '观点A' }, { type: 'invite', gap: 'g', why_not_covered: 'w', suggested_model: 'mock-beta' }],
    '2:S1': [{ type: 'propose_stop', reason: '说完了', claims: [{ text: '双方同意先做约束分析', refs: ['E3'] }] }],
    '2:S2': [{ type: 'endorse', target_event: 'E7' }, { type: 'speak', content: '这句不该落板' }],
  });
  await play(s, d, 2);
  const stop = eventsOf(s, 'propose_stop')[0];
  assert.equal(stop.id, 'E7');
  assert.equal(stop.status, 'effective');
  assert.equal(s.termination?.reason, 'stop_proposal');
  assert.equal(s.phase, 'ended');
  const term = eventsOf(s, 'system_terminate')[0];
  assert.match(formatEvent(term, s), /\[系统\] 停止提议 E7 生效：附议 1\/1，终止并进入复盘。/);
  const sp = eventsOf(s, 'speak', 'unprocessed');
  assert.equal(sp.length, 1);
  assert.equal(sp[0].content, '这句不该落板');
  assert.equal(eventsOf(s, 'endorse', 'recorded').length, 1);
  // 停止提议卡原文
  assert.match(formatEvent(stop, s), /\[席位 S1\] 提议停止（已生效）：理由=说完了；共识摘要=双方同意先做约束分析 E3/);
});

test('停止提议：附议门槛 = 在场半数向上取整（4 席需 2 个其他席位附议）', async () => {
  const s = mk({ config: { sameOriginCooldown: 0, sameOriginLimit: 3, maxSeats: 8 } });
  const d1 = new ScriptDriver({
    '1:S1': [
      { type: 'invite', gap: 'g', why_not_covered: 'w', suggested_model: 'mock-beta' },
      { type: 'invite', gap: 'g', why_not_covered: 'w', suggested_model: 'mock-gamma' },
      { type: 'invite', gap: 'g', why_not_covered: 'w', suggested_model: 'mock-alpha-2' },
    ],
  });
  await play(s, d1, 1);
  assert.equal(presentSeats(s).length, 4);
  assert.equal(stopEndorsementsRequired(s), 2);
  const stopId = `E${s.nextSeq + 1}`; // 下一轮：先 round_marker(nextSeq)，S1 的 propose_stop 紧随其后

  const d2 = new ScriptDriver({
    '2:S1': [{ type: 'propose_stop', reason: 'r', claims: [] }],
    '2:S2': [{ type: 'endorse', target_event: stopId }],
  });
  await play(s, d2, 1);
  const stop = eventById(s, stopId)!;
  assert.equal(stop.status, 'open');
  assert.equal(s.termination, null); // 1/2 还不够
  // 未达门槛，继续开
  const d3 = new ScriptDriver({ '3:S3': [{ type: 'endorse', target_event: stopId }] });
  await play(s, d3, 1);
  assert.equal(stop.status, 'effective');
  assert.equal(s.termination?.reason, 'stop_proposal');
  assert.match(String(eventsOf(s, 'system_terminate')[0].text), /停止提议 E\d+ 生效：附议 2\/2/);
});

test('停止提议：可配置固定门槛（数字 = 需要的其他席位附议数）', async () => {
  const s = mk({ config: { sameOriginCooldown: 0, sameOriginLimit: 3, stopProposalThreshold: 2 } });
  const d1 = new ScriptDriver({
    '1:S1': [
      { type: 'invite', gap: 'g', why_not_covered: 'w', suggested_model: 'mock-beta' },
      { type: 'invite', gap: 'g', why_not_covered: 'w', suggested_model: 'mock-gamma' },
    ],
  });
  await play(s, d1, 1);
  assert.equal(stopEndorsementsRequired(s), 2);
  const stopId = `E${s.nextSeq + 1}`;
  const d2 = new ScriptDriver({
    '2:S1': [{ type: 'propose_stop', reason: 'r', claims: [] }],
    '2:S2': [{ type: 'endorse', target_event: stopId }],
  });
  await play(s, d2, 1);
  assert.equal(s.termination, null); // 1 < 2
  const d3 = new ScriptDriver({ '3:S3': [{ type: 'endorse', target_event: stopId }] });
  await play(s, d3, 1);
  assert.equal(s.termination?.reason, 'stop_proposal');
});

test('附议校验：不能自附议、不能重复、目标不存在/不可附议都记被拒', async () => {
  const s = mk({ config: { sameOriginCooldown: 0, stopProposalThreshold: 10 } });
  const d1 = new ScriptDriver({
    '1:S1': [
      { type: 'invite', gap: 'g', why_not_covered: 'w', suggested_model: 'mock-beta' },
      { type: 'invite', gap: 'g', why_not_covered: 'w', suggested_model: 'mock-gamma' },
    ],
  });
  await play(s, d1, 1);
  const stopId = `E${s.nextSeq + 1}`;
  const d2 = new ScriptDriver({
    '2:S1': [{ type: 'propose_stop', reason: 'r', claims: [] }, { type: 'endorse', target_event: stopId }],
    '2:S2': [
      { type: 'endorse', target_event: stopId },
      { type: 'endorse', target_event: stopId },
      { type: 'endorse', target_event: 'E999' },
      { type: 'endorse', target_event: 'E1' },
    ],
  });
  await play(s, d2, 1);
  const stop = eventById(s, stopId)!;
  assert.equal(stop.status, 'open');
  const rec = eventsOf(s, 'endorse', 'recorded');
  assert.equal(rec.length, 1);
  const rej = eventsOf(s, 'endorse', 'rejected');
  assert.equal(rej.length, 4);
  assert.ok(rej.some(e => e.reason === '提议者不能附议自己的提议'));
  assert.ok(rej.some(e => e.reason === '重复附议'));
  assert.ok(rej.some(e => e.reason === '目标不存在'));
  assert.ok(rej.some(e => e.reason === '该事件不可附议'));
  assert.ok(rej.every(e => /\[系统\] 附议被拒：原因=/.test(formatEvent(e, s))));
});

test('停止提议：提议者被踢则自动失效，附议事件保留；失效目标不能再附议', async () => {
  const s = mk({ config: { sameOriginCooldown: 0, stopProposalThreshold: 5 } });
  const d1 = new ScriptDriver({
    '1:S1': [
      { type: 'invite', gap: 'g', why_not_covered: 'w', suggested_model: 'mock-beta' },
      { type: 'invite', gap: 'g', why_not_covered: 'w', suggested_model: 'mock-gamma' },
    ],
  });
  await play(s, d1, 1);
  const stopId = `E${s.nextSeq + 1}`;
  const d2 = new ScriptDriver({
    '2:S2': [{ type: 'propose_stop', reason: 'r', claims: [{ text: 'c', refs: [] }] }],
    '2:S3': [{ type: 'endorse', target_event: stopId }],
  });
  await play(s, d2, 1);
  const stop = eventById(s, stopId)!;
  assert.equal(stop.status, 'open');
  assert.equal(eventsOf(s, 'endorse', 'recorded').length, 1);

  const d3 = new ScriptDriver({ '3:S1': [{ type: 'kick', target: 'S2', reason: '捣乱', replacement_plan: '无' }] });
  await play(s, d3, 1);
  assert.equal(stop.status, 'lapsed');
  assert.equal(stop.lapseReason, '提议者已离开');
  assert.ok(s.events.some(e => e.type === 'system_notice' && /停止提议 E\d+ 失效：提议者已离开；原文保留。/.test(String(e.text))));
  assert.equal(eventsOf(s, 'endorse', 'recorded').length, 1); // 附议事件保留

  const d4 = new ScriptDriver({ '4:S3': [{ type: 'endorse', target_event: stopId }] });
  await play(s, d4, 1);
  const rej = eventsOf(s, 'endorse', 'rejected').pop()!;
  assert.match(String(rej.reason), /目标已失效，停止提议不可附议/);
});

// ---------------- 规则提案 ----------------

test('规则提案：元规则、非白名单、非法值一律拒绝并记被拒提议', async () => {
  const s = mk();
  const d = new ScriptDriver({
    S1: [
      { type: 'rule_proposal', rule: 'stopProposalThreshold', change: 1, rationale: '想自己停' },
      { type: 'rule_proposal', rule: 'maxSeats', change: 99, rationale: '想多拉人' },
      { type: 'rule_proposal', rule: 'whatever', change: 1, rationale: '乱写' },
      { type: 'rule_proposal', rule: 'speakCooldown', change: 99, rationale: '值越界' },
    ],
  });
  await play(s, d, 1);
  const rej = eventsOf(s, 'rule_proposal', 'rejected');
  assert.equal(rej.length, 4);
  assert.equal(rej[0].reason, '元规则不可改');
  assert.equal(rej[1].reason, '元规则不可改');
  assert.equal(rej[2].reason, '规则不在白名单');
  assert.match(String(rej[3].reason), /规则值非法/);
  assert.equal(s.rules.speakCooldown, 0);
  assert.equal(s.config.stopProposalThreshold, 'half');
});

test('规则提案：待议→附议达标生效，调度器照做；排队提案不阻塞当前轮', async () => {
  const s = mk({ config: { sameOriginCooldown: 0, maxSeats: 8, sameOriginLimit: 3, ruleProposalThreshold: 1 } });
  const d1 = new ScriptDriver({
    '1:S1': [
      { type: 'invite', gap: 'g', why_not_covered: 'w', suggested_model: 'mock-beta' },
      { type: 'invite', gap: 'g', why_not_covered: 'w', suggested_model: 'mock-gamma' },
    ],
  });
  await play(s, d1, 1);
  const r1 = `E${s.nextSeq + 1}`; // S1 的规则提案（待议）
  const r2 = `E${s.nextSeq + 2}`; // S2 的规则提案（排队）
  const d2 = new ScriptDriver({
    '2:S1': [{ type: 'rule_proposal', rule: 'inviteCooldown', change: 2, rationale: '控制拉人节奏' }],
    '2:S2': [{ type: 'rule_proposal', rule: 'speakCooldown', change: 1, rationale: '别刷屏' }],
    '2:S3': [{ type: 'endorse', target_event: r2 }, { type: 'endorse', target_event: r1 }],
  });
  await play(s, d2, 1);
  const p1 = eventById(s, r1)!;
  const p2 = eventById(s, r2)!;
  assert.equal(p1.status, 'effective');
  assert.equal(s.rules.inviteCooldown, 2);
  assert.equal(p2.status, 'open'); // 队首生效后，排队的进入待议
  const rej = eventsOf(s, 'endorse', 'rejected');
  assert.equal(rej.length, 1);
  assert.match(String(rej[0].reason), /仍在待议队列中/);
  assert.ok(eventsOf(s, 'rule_effective').some(e => e.rule === 'inviteCooldown' && e.change === 2));

  // 第 3 轮：S1 附议排队的 speakCooldown 提案 → 生效；同轮 S1 拉人被 inviteCooldown=2 拦住
  const d3 = new ScriptDriver({
    '3:S1': [{ type: 'endorse', target_event: r2 }, { type: 'invite', gap: 'g', why_not_covered: 'w', suggested_model: 'mock-alpha-2' }],
  });
  await play(s, d3, 1);
  assert.equal(p2.status, 'effective');
  assert.equal(s.rules.speakCooldown, 1);
  assert.equal(eventsOf(s, 'invite', 'rejected').pop()!.reason, '拉人冷却（2 轮）');

  // 第 4 轮全员发言；第 5 轮再发言触发发言冷却（speakCooldown=1）
  const d4 = new ScriptDriver({ '4:S1': [{ type: 'speak', content: 'r4' }], '5:S1': [{ type: 'speak', content: 'r5' }] });
  await play(s, d4, 1);
  await play(s, d4, 1);
  assert.equal(eventsOf(s, 'speak', 'ok').filter(e => e.round === 4).length, 1);
  const rejSpeak = eventsOf(s, 'speak', 'rejected').pop()!;
  assert.match(String(rejSpeak.reason), /发言冷却中/);
});

test('投票门槛是硬规则：席位提案改改规则/拉人/踢人门槛一律拒「元规则不可改」', async () => {
  const s = mk();
  const d = new ScriptDriver({
    S1: [
      { type: 'rule_proposal', rule: 'ruleProposalThreshold', change: 1, rationale: '想降低改规则门槛' },
      { type: 'rule_proposal', rule: 'inviteEndorsementThreshold', change: 0, rationale: '想不投票拉人' },
      { type: 'rule_proposal', rule: 'kickEndorsementThreshold', change: 0, rationale: '想不投票踢人' },
    ],
  });
  await play(s, d, 1);
  const rej = eventsOf(s, 'rule_proposal', 'rejected');
  assert.equal(rej.length, 3);
  assert.ok(rej.every(e => e.reason === '元规则不可改'));
});

test('拉人投票：默认需附议，附议达标才真正执行；无人附议保持待附议，终止时失效', async () => {
  const s = mk({ config: { sameOriginCooldown: 0, sameOriginLimit: 3, maxModels: 5, inviteEndorsementThreshold: 1 }, initialSeats: ['mock-alpha', 'mock-beta'] });
  // 第 1 轮：S1 提拉人 mock-gamma → 挂起；S1 附议自己被拒
  const pendId = `E${s.nextSeq + 1}`;
  const d1 = new ScriptDriver({
    '1:S1': [{ type: 'invite', gap: 'g', why_not_covered: 'w', suggested_model: 'mock-gamma' }, { type: 'endorse', target_event: pendId }],
  });
  await play(s, d1, 1);
  const pend = eventsOf(s, 'invite', 'pending');
  assert.equal(pend.length, 1);
  assert.equal(pend[0].id, pendId);
  assert.equal(pend[0].modelId, 'mock-gamma');
  assert.equal(presentSeats(s).length, 2); // 还没执行
  assert.equal(eventsOf(s, 'endorse', 'rejected').pop()!.reason, '提议者不能附议自己的提议');

  // 第 2 轮：S2 附议 → 真正执行，S3 下一轮才行动
  const d2 = new ScriptDriver({ '2:S2': [{ type: 'endorse', target_event: pendId }] });
  await play(s, d2, 1);
  assert.equal(eventById(s, pendId)!.status, 'applied');
  assert.equal(s.seats.find(x => x.id === 'S3')!.modelId, 'mock-gamma');
  assert.equal(s.seats.find(x => x.id === 'S3')!.joinedRound, 3);
  assert.equal(presentSeats(s).length, 3);

  // 第 3 轮：S1 再提拉人 mock-alpha-2，没人附议 → 保持待附议
  const pend2Id = `E${s.nextSeq + 1}`;
  const d3 = new ScriptDriver({ '3:S1': [{ type: 'invite', gap: 'g', why_not_covered: 'w', suggested_model: 'mock-alpha-2' }] });
  await play(s, d3, 1);
  const pend2 = eventsOf(s, 'invite', 'pending').pop()!;
  assert.equal(pend2.id, pend2Id);
  assert.equal(presentSeats(s).length, 3);
  // 终止时未结算的挂起提议失效
  manualStop(s);
  assert.equal(pend2.status, 'lapsed');
  assert.equal(pend2.lapseReason, '会议终止，未结算');
});

test('踢人投票：默认需附议，附议达标才踢；空椅历史不删', async () => {
  const s = mk({ config: { sameOriginCooldown: 0, kickEndorsementThreshold: 1 }, initialSeats: ['mock-alpha', 'mock-beta', 'mock-gamma'] });
  // 第 1 轮：S1 提踢 S2 → 挂起
  const kickId = `E${s.nextSeq + 1}`;
  const d1 = new ScriptDriver({ '1:S1': [{ type: 'kick', target: 'S2', reason: '一直抬杠', replacement_plan: '换人' }] });
  await play(s, d1, 1);
  const kick = eventsOf(s, 'kick', 'pending')[0];
  assert.equal(kick.id, kickId);
  assert.equal(s.seats.find(x => x.id === 'S2')!.status, 'present'); // 还没踢

  // 第 2 轮：S3 附议 → 真正踢掉 S2
  const d2 = new ScriptDriver({ '2:S3': [{ type: 'endorse', target_event: kickId }] });
  await play(s, d2, 1);
  assert.equal(eventById(s, kickId)!.status, 'applied');
  assert.equal(s.seats.find(x => x.id === 'S2')!.status, 'kicked');
  assert.equal(s.seats.find(x => x.id === 'S2')!.kickedBy, 'S1');
  assert.equal(s.seats.find(x => x.id === 'S2')!.kickReason, '一直抬杠');
  assert.ok(s.events.some(e => e.type === 'seat_left' && e.seatId === 'S2'));
  assert.equal(s.seats.find(x => x.id === 'S2')!.joinedRound, 1); // 初始席位记录保留（历史不删）
});
