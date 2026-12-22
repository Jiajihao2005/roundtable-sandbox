import test from 'node:test';
import assert from 'node:assert/strict';
import { manualStop, terminate } from '../src/core/engine.ts';
import { ScriptDriver, mk, play } from './helpers.ts';

test('无尽模式：空轮不终止；停止提议被拒；只有手动停止能结束', async () => {
  const s = mk({ endless: true, config: { consecutiveEmptyThreshold: 2 } });
  await play(s, new ScriptDriver({}), 6);
  assert.equal(s.phase, 'running'); // 空轮再多也不停
  assert.equal(s.termination, null);
  assert.ok(s.emptyStreak >= 2);

  const d = new ScriptDriver({ S1: [{ type: 'propose_stop', reason: '不想聊了', claims: [] }] });
  await play(s, d, 1);
  const rej = s.events.find(e => e.type === 'propose_stop');
  assert.equal(rej?.status, 'rejected');
  assert.match(String(rej?.reason), /无尽模式/);
  assert.equal(s.phase, 'running');

  assert.equal(manualStop(s).ok, true);
  assert.equal(s.termination?.reason, 'manual');
});

test('无尽模式：token 预算 / 轮次上限 / 空轮阈值 都不触发终止（手动才停）', async () => {
  const s = mk({ endless: true, config: { tokenLimit: 1, maxRounds: 1, consecutiveEmptyThreshold: 1 } });
  const d = new ScriptDriver({ S1: [{ type: 'speak', content: '还在说' }] });
  await play(s, d, 3);
  assert.equal(s.phase, 'running');
  assert.equal(s.termination, null);
  assert.ok(s.usage.total >= 1);

  // 直接调用 terminate 也不会把无尽局弄停（除 manual 外）
  terminate(s, 'empty_rounds', 'x');
  assert.equal(s.termination, null);
  terminate(s, 'budget_tokens', 'x');
  assert.equal(s.termination, null);

  assert.equal(manualStop(s).ok, true);
  assert.equal(s.termination?.reason, 'manual');
});

test('无尽模式：席位 prompt 会说明无尽模式，且不再给 propose_stop 动作', async () => {
  const s = mk({ endless: true });
  const d = new ScriptDriver({ '1:S1': [{ type: 'speak', content: 'x' }] });
  await play(s, d, 1);
  const p = d.prompts[0].prompt;
  assert.match(p, /无尽模式/);
  assert.ok(!p.includes('"type":"propose_stop"'));
  assert.match(p, /只有主席手动/);
});

test('普通模式不受影响：达到空轮阈值仍会终止', async () => {
  const s = mk({ config: { consecutiveEmptyThreshold: 2 } });
  await play(s, new ScriptDriver({}), 5);
  assert.equal(s.phase, 'ended');
  assert.equal(s.termination?.reason, 'empty_rounds');
});
