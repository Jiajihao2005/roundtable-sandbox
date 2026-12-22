import type { MeetingState, ModelDef } from '../src/core/types.ts';
import type { DriverRequest, DriverResponse, ModelDriver } from '../src/core/driver.ts';
import { createMeeting, startMeeting } from '../src/core/engine.ts';
import { runRound } from '../src/core/runner.ts';

export const POOL: ModelDef[] = [
  { id: 'mock-alpha', name: 'Alpha', icon: '◆', tags: ['分析', '结构'], family: 'Mock-A', provider: 'mock' },
  { id: 'mock-beta', name: 'Beta', icon: '▲', tags: ['质疑', '风险', '反方'], family: 'Mock-B', provider: 'mock' },
  { id: 'mock-gamma', name: 'Gamma', icon: '●', tags: ['用户', '产品', '场景'], family: 'Mock-C', provider: 'mock' },
  { id: 'mock-alpha-2', name: 'Alpha-II', icon: '◇', tags: ['分析', '细节'], family: 'Mock-A', provider: 'mock' },
];

/** 测试用固定默认配置（旧默认 + 投票门槛 0），与生产 DEFAULT_CONFIG 解耦 */
const TEST_CONFIG: Record<string, unknown> = {
  maxSeats: 6, maxModels: 4, sameOriginLimit: 2, sameOriginCooldown: 3,
  kickCooldown: 1, reinviteAfterKickCooldown: 3, consecutiveEmptyThreshold: 3,
  maxRounds: 20, tokenLimit: null, timeLimitSec: null,
  ruleProposalThreshold: 0, inviteEndorsementThreshold: 0, kickEndorsementThreshold: 0,
  minStopRound: 0, stopProposalThreshold: 'half',
};

export type ScriptEntry = unknown[] | ((state: MeetingState, seatId: string, round: number) => unknown[]);
export type Script = Record<string, ScriptEntry>;

/** 脚本化驱动：按 "轮:席位" 或 "席位" 返回动作数组，并记录每次收到的 prompt */
export class ScriptDriver implements ModelDriver {
  name = 'script';
  script: Script;
  prompts: { seat: string; round: number; prompt: string }[] = [];

  constructor(script: Script) {
    this.script = script;
  }

  async complete(req: DriverRequest): Promise<DriverResponse> {
    if (!req.seat) return { text: '{}', usage: { input: 0, output: 0 } };
    this.prompts.push({ seat: req.seat.id, round: req.round, prompt: req.prompt });
    const entry = this.script[`${req.round}:${req.seat.id}`] ?? this.script[req.seat.id] ?? [];
    const actions = typeof entry === 'function' ? entry(req.state, req.seat.id, req.round) : entry;
    const text = JSON.stringify({ actions });
    return { text, usage: { input: 10, output: 5 } };
  }
}

export function mk(overrides: { config?: Record<string, unknown>; pool?: ModelDef[]; seed?: string; brief?: Record<string, string>; initialSeats?: string[]; endless?: boolean } = {}): MeetingState {
  const state = createMeeting({
    brief: { title: '测试局', description: '描述', question: '测试问题是什么？', deliverable: '测试交付物', stakes: '测试赌注', ...(overrides.brief ?? {}) },
    config: { ...TEST_CONFIG, ...(overrides.config ?? {}) },
    pool: overrides.pool ?? POOL,
    seedModelId: overrides.seed ?? 'mock-alpha',
    initialSeats: overrides.initialSeats,
    endless: overrides.endless,
    driverKind: 'mock',
  });
  startMeeting(state);
  return state;
}

export async function play(state: MeetingState, driver: ModelDriver, rounds = 10, tools?: (ctx: any) => Promise<string>): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    if (state.phase !== 'running' || state.termination) break;
    const r = await runRound(state, driver, tools);
    if (r.ended) break;
  }
}

export function findEvent(state: MeetingState, pred: (e: MeetingState['events'][number]) => boolean) {
  return state.events.find(pred);
}

export function eventsOf(state: MeetingState, type: string, status?: string) {
  return state.events.filter(e => e.type === type && (status === undefined || e.status === status));
}
