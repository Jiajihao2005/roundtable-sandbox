import test from 'node:test';
import assert from 'node:assert/strict';
import { MockDriver } from '../src/core/mock-driver.ts';
import { runRound } from '../src/core/runner.ts';
import { runReview } from '../src/core/review.ts';
import { eventsOf, mk } from './helpers.ts';
import { formatEvent } from '../src/core/format.ts';

test('Mock 驱动能完整演完一局：拉人、提问、规则提案、停止提议、复盘', async () => {
  const s = mk({ config: { maxRounds: 30, paceMs: 0 } });
  const d = new MockDriver();
  let guard = 0;
  while (s.phase === 'running' && !s.termination && guard++ < 30) {
    await runRound(s, d);
  }
  assert.equal(s.termination?.reason, 'stop_proposal');
  assert.equal(s.phase, 'ended');
  assert.ok(eventsOf(s, 'invite', 'applied').length >= 1);
  assert.ok(eventsOf(s, 'seat_joined').length >= 1);
  assert.ok(eventsOf(s, 'ask_user').length >= 1);
  assert.ok(eventsOf(s, 'rule_proposal', 'effective').length >= 1);
  assert.equal(s.rules.speakCooldown, 1);
  assert.ok(eventsOf(s, 'propose_stop', 'effective').length >= 1);
  assert.ok(eventsOf(s, 'endorse', 'recorded').length >= 1);
  assert.ok(eventsOf(s, 'system_terminate').length === 1);

  await runReview(s, null);
  assert.ok(s.review);
  assert.equal(s.review!.generatedBy, 'deterministic');
  assert.ok(s.review!.stopProposals.some(p => p.status === 'effective'));
  assert.ok(s.review!.ruleEvolution.some(r => /→ 已生效/.test(r.text)));
  assert.ok(s.review!.userQuestions.length >= 1);

  // 每条事件都能被格式化，不抛错
  for (const e of s.events) {
    assert.equal(typeof formatEvent(e, s), 'string');
  }
  // 导出再读回：回放文件往返
  const round = JSON.parse(JSON.stringify(s));
  assert.equal(round.events.length, s.events.length);
  assert.equal(round.review.generatedBy, 'deterministic');
});
