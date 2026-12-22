import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDeterministicReview, computeSameOrigin, mergeModelReview, runReview } from '../src/core/review.ts';
import { manualStop } from '../src/core/engine.ts';
import { ScriptDriver, mk, play } from './helpers.ts';

test('同源意见占比口径：同模型席位有效发言数 / 全部有效发言数，并列出同源席位清单', async () => {
  const s = mk({ config: { sameOriginCooldown: 0, sameOriginLimit: 3 } });
  const d = new ScriptDriver({
    '1:S1': [{ type: 'speak', content: 's1-r1' }, { type: 'invite', gap: 'g', why_not_covered: 'w', suggested_model: 'mock-beta' }, { type: 'invite', gap: 'g', why_not_covered: 'w', suggested_model: 'mock-alpha' }],
    '2:S1': [{ type: 'speak', content: 's1-r2' }],
    '2:S2': [{ type: 'speak', content: 's2-r2' }],
    '2:S3': [{ type: 'speak', content: 's3-r2' }],
  });
  await play(s, d, 2);
  const st = computeSameOrigin(s);
  // S1、S3 同为 mock-alpha（2 席，同源）；S2 为 mock-beta 单独
  assert.deepEqual(st.seats.sort(), ['S1', 'S3']);
  assert.equal(st.totalSpeaks, 4); // 第 1 轮 S1×1 + 第 2 轮 S1/S2/S3×3
  assert.equal(st.sameOriginSpeaks, 3); // S1 两次 + S3 一次
  assert.equal(st.share, 3 / 4);
  assert.deepEqual(st.byModel['mock-alpha'], { seats: ['S1', 'S3'], speaks: 3 });
});

test('确定性复盘：时间线、停止提议、被拒提议、用户问题、未决清单齐全且回链', async () => {
  const s = mk({ config: { sameOriginCooldown: 0 } });
  const d1 = new ScriptDriver({
    '1:S1': [
      { type: 'speak', content: '观点一' },
      { type: 'invite', gap: 'g', why_not_covered: 'w', suggested_model: 'mock-beta' },
      { type: 'invite', gap: 'g', why_not_covered: 'w', suggested_model: 'not-in-pool' },
      { type: 'ask_user', question: '优先级？', why_only_user: '只有用户知道' },
    ],
  });
  await play(s, d1, 1);
  const stopId = `E${s.nextSeq + 1}`;
  const d2 = new ScriptDriver({
    '2:S1': [{ type: 'propose_stop', reason: '差不多了', claims: [{ text: '有共识：先拆约束', refs: ['E3'] }, { text: '没有回链的共识', refs: [] }] }],
    '2:S2': [{ type: 'endorse', target_event: stopId }],
  });
  await play(s, d2, 1);
  assert.equal(s.termination?.reason, 'stop_proposal');
  const rep = buildDeterministicReview(s);
  assert.equal(rep.topic.title, '测试局');
  assert.equal(rep.participants.length, 2);
  assert.equal(rep.participants[1].invitedBy, 'S1');
  assert.equal(rep.participants[1].joinedRound, 2);
  // 时间线包含加入、终止
  assert.ok(rep.timeline.some(t => /S2 加入/.test(t.text)));
  assert.ok(rep.timeline.some(t => /终止并进入复盘/.test(t.text)));
  // 被拒提议完整保留（池外拉人被拒）
  assert.ok(rep.rejectedProposals.some(p => p.type === 'invite' && p.reason === '模型池无匹配' && /建议模型：not-in-pool/.test(p.original)));
  // 停止提议与附议记录
  assert.equal(rep.stopProposals.length, 1);
  assert.equal(rep.stopProposals[0].eventId, stopId);
  assert.equal(rep.stopProposals[0].status, 'effective');
  assert.equal(rep.stopProposals[0].proposer, 'S1');
  assert.deepEqual(rep.stopProposals[0].endorsers, ['S2']);
  assert.equal(rep.stopProposals[0].required, 1);
  assert.equal(rep.endorsements.length, 1);
  // 用户问题 + 未决（终止时未回复 → 过期进未决清单）
  assert.equal(rep.userQuestions.length, 1);
  assert.equal(rep.userQuestions[0].status, 'expired');
  assert.equal(rep.unresolved.length, 1);
  assert.equal(rep.unresolved[0].question, '优先级？');
  // 共识来自生效停止提议；无回链的条目判未证实
  assert.equal(rep.consensus.length, 2);
  assert.equal(rep.consensus[0].verified, true);
  assert.deepEqual(rep.consensus[0].refs, ['E3']);
  assert.equal(rep.consensus[1].verified, false);
  assert.match(String(rep.consensus[1].note), /未证实共识/);
  assert.equal(rep.verification.unverifiedClaims, 1);
  // 复盘消耗另列：本局 3 次调用（第 1 轮 1 次 + 第 2 轮 2 次）×15
  assert.equal(rep.usage.meeting.total, 3 * 15);
  assert.equal(rep.usage.review, null);
  assert.equal(rep.usage.rounds, 2);
});

test('确定性复盘：空轮与冷场完整记录', async () => {
  const s = mk({ config: { consecutiveEmptyThreshold: 5 } });
  await play(s, new ScriptDriver({}), 10);
  assert.equal(s.termination?.reason, 'empty_rounds');
  const rep = buildDeterministicReview(s);
  assert.equal(rep.emptyRounds.length, 5);
  assert.deepEqual(rep.emptyRounds.map(e => e.round), [1, 2, 3, 4, 5]);
  assert.equal(rep.stopProposals.length, 0);
  assert.equal(rep.usage.termination?.reason, 'empty_rounds');
});

test('复盘模型引用校验：不存在的 id 记无效引用，无回链的共识标未证实', async () => {
  const s = mk();
  const d = new ScriptDriver({
    '1:S1': [{ type: 'speak', content: '真实发言' }, { type: 'invite', gap: 'g', why_not_covered: 'w', suggested_model: 'mock-beta' }],
    '2:S1': [{ type: 'speak', content: '第二句' }],
    '2:S2': [{ type: 'speak', content: 'S2 的话' }],
  });
  await play(s, d, 2);
  manualStop(s);
  const base = buildDeterministicReview(s);
  const merged = mergeModelReview(s, base, {
    positions: [{ seat: 'S1', text: 'S1 认为要先拆约束', refs: ['E3'] }, { seat: 'S2', text: 'S2 编了个不存在的引用', refs: ['E999'] }],
    disagreements: [{ text: '双方在优先级上有分歧', refs: ['E9'] }, { text: '无引用分歧', refs: [] }],
    consensus: [{ text: '真实共识', refs: ['E9'] }, { text: '凭空共识', refs: ['E999'] }, { text: '没引用的共识', refs: [] }],
    risks: [{ text: '遗留风险描述', refs: ['E3'] }],
    timeline: [{ round: 1, text: '模型补充时间线', refs: ['E3'] }],
  });
  assert.equal(merged.generatedBy, 'model');
  assert.equal(merged.verification.invalidRefs.length, 2);
  assert.deepEqual(merged.verification.invalidRefs.map(x => x.ref).sort(), ['E999', 'E999']);
  const cons = merged.consensus;
  assert.equal(cons.length, 3);
  assert.equal(cons[0].verified, true);
  assert.equal(cons[1].verified, false);
  assert.match(String(cons[1].note), /含无效引用：E999/);
  assert.equal(cons[2].verified, false);
  assert.match(String(cons[2].note), /未证实共识/);
  assert.equal(merged.verification.unverifiedClaims, 2);
  // 分歧：有回链但有效 → 精确；无回链 → 未证实
  assert.equal(merged.disagreements[0].verified, true);
  assert.equal(merged.disagreements[1].verified, false);
  // 职位里含无效引用的 viewed false
  assert.equal(merged.positions[0].verified, true);
  assert.equal(merged.positions[1].verified, false);
  // 确定性区块仍在
  assert.equal(merged.participants.length, 2);
  assert.equal(merged.stopProposals.length, 0);
  assert.ok(merged.rejectedProposals.length >= 0);
  // 模型补充的时间线条目追加在确定性时间线后
  assert.ok(merged.timeline.some(t => t.text === '模型补充时间线' && t.verified === true));
});

test('runReview：无复盘模型时确定性复盘；有模型时消耗另列，不混进会议预算', async () => {
  const s = mk();
  const d = new ScriptDriver({ '1:S1': [{ type: 'speak', content: 'x' }] });
  await play(s, d, 1);
  manualStop(s);
  const usageBefore = { ...s.usage };
  await runReview(s, null);
  assert.equal(s.review?.generatedBy, 'deterministic');
  assert.deepEqual(s.reviewUsage, { input: 0, output: 0, total: 0 });
  assert.deepEqual(s.usage, usageBefore);

  const reviewer = {
    name: 'fake-reviewer',
    async complete() {
      return {
        text: JSON.stringify({ positions: [{ seat: 'S1', text: '立场', refs: ['E3'] }], disagreements: [], consensus: [], risks: [], timeline: [] }),
        usage: { input: 111, output: 22 },
      };
    },
  };
  const s2 = mk();
  await play(s2, new ScriptDriver({ '1:S1': [{ type: 'speak', content: 'x' }] }), 1);
  manualStop(s2);
  const before = { ...s2.usage };
  await runReview(s2, reviewer as any);
  assert.equal(s2.review?.generatedBy, 'model');
  assert.deepEqual(s2.reviewUsage, { input: 111, output: 22, total: 133 });
  assert.deepEqual(s2.usage, before); // 会议预算没被复盘吃掉
  assert.deepEqual(s2.review?.usage.meeting, before);
  assert.equal(s2.review?.usage.review?.total, 133);
  assert.equal(s2.review?.verification.invalidRefs.length, 0);
});

test('runReview：复盘模型输出无法解析时回退确定性复盘并说明', async () => {
  const s = mk();
  await play(s, new ScriptDriver({ '1:S1': [{ type: 'speak', content: 'x' }] }), 1);
  manualStop(s);
  const bad = { name: 'bad', async complete() { return { text: '不是 JSON', usage: { input: 5, output: 1 } }; } };
  await runReview(s, bad as any);
  assert.equal(s.review?.generatedBy, 'deterministic');
  assert.ok(s.review?.notes.some(n => /无法解析/.test(n)));
  assert.equal(s.reviewUsage?.total, 6);
});
