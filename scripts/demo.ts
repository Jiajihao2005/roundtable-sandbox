// 终端演示：不用起服务、不用任何 key，跑完一局 Mock 会议并打印留言板与复盘摘要
import { createMeeting, startMeeting } from '../src/core/engine.ts';
import { runRound } from '../src/core/runner.ts';
import { MockDriver } from '../src/core/mock-driver.ts';
import { runReview } from '../src/core/review.ts';
import { formatEvent } from '../src/core/format.ts';

// 演示专用：本地 Mock 模型池（不需要任何 key）
const MOCK_POOL = [
  { id: 'mock-alpha', name: 'Alpha', icon: '◆', tags: ['分析', '结构'], family: 'Mock-A', provider: 'mock' as const },
  { id: 'mock-beta', name: 'Beta', icon: '▲', tags: ['质疑', '风险'], family: 'Mock-B', provider: 'mock' as const },
  { id: 'mock-gamma', name: 'Gamma', icon: '●', tags: ['用户', '产品'], family: 'Mock-C', provider: 'mock' as const },
];

const state = createMeeting({
  pool: MOCK_POOL,
  config: { maxSeats: 6, maxModels: 4, sameOriginLimit: 2, sameOriginCooldown: 0, kickCooldown: 0, reinviteAfterKickCooldown: 0, consecutiveEmptyThreshold: 3, maxRounds: 20, tokenLimit: null, timeLimitSec: null, ruleProposalThreshold: 0, inviteEndorsementThreshold: 0, kickEndorsementThreshold: 0, minStopRound: 0, stopProposalThreshold: 'half' },
  brief: {
    title: '演示局：先做 A 还是先做 B',
    description: '预算只够做一个方向，先做哪个？',
    question: '预算只够做一个，先做 A 还是先做 B？',
    deliverable: '一个可执行结论',
    stakes: '选错浪费一个季度',
  },
  seedModelId: 'mock-alpha',
  driverKind: 'mock',
});
startMeeting(state);
console.log(formatEvent(state.events[0], state));
const driver = new MockDriver();
let printed = 1;
while (state.phase === 'running' && !state.termination) {
  await runRound(state, driver);
  for (const e of state.events.slice(printed)) {
    if (e.type !== 'round_marker') console.log(formatEvent(e, state));
  }
  printed = state.events.length;
  console.log('');
}
await runReview(state, null);
const r = state.review!;
console.log('———— 复盘 ————');
console.log(`终止：${state.termination?.reason} / ${state.termination?.detail ?? ''}`);
console.log(`同源意见占比：${(r.sameOrigin.share * 100).toFixed(1)}%（${r.sameOrigin.sameOriginSpeaks}/${r.sameOrigin.totalSpeaks} 条有效发言）`);
console.log(`停止提议：${r.stopProposals.map(s => `${s.eventId}:${s.status}`).join('、') || '无'}`);
console.log(`被拒提议 ${r.rejectedProposals.length} 条；空轮 ${r.emptyRounds.length} 条；未决问题 ${r.unresolved.length} 条`);
console.log(`会议 token ${r.usage.meeting.total}；复盘消耗另列 ${r.usage.review ? r.usage.review.total : 0}`);
console.log(r.notes.join('\n'));
