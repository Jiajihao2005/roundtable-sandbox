// 留言板事件渲染：一律第三人称（[席位 S1] / [系统] / [主席输入]）
import type { BoardEvent, Claim, MeetingState } from './types.ts';

function modelLabel(state: MeetingState, modelId: unknown): string {
  const m = state.pool.find(p => p.id === modelId);
  return m ? `${m.name}（${m.icon}）` : String(modelId ?? '');
}

export function ruleStatusLabel(status: string, reason?: string): string {
  switch (status) {
    case 'open': return '待议';
    case 'queued': return '排队中';
    case 'effective': return '已生效';
    case 'lapsed': return '失效';
    case 'unprocessed': return '未处理';
    case 'rejected': return `被拒${reason ? `：${reason}` : ''}`;
    default: return String(status);
  }
}

export function askStatusLabel(status: string, reason?: string): string {
  switch (status) {
    case 'pending': return '待回复';
    case 'replied': return '已注入';
    case 'expired': return '已过期（未决）';
    case 'unprocessed': return '未处理';
    case 'rejected': return `被拒${reason ? `：${reason}` : ''}`;
    default: return String(status);
  }
}

export function stopStatusLabel(status: string, reason?: string): string {
  switch (status) {
    case 'open': return '待附议';
    case 'effective': return '已生效';
    case 'lapsed': return '失效';
    case 'unprocessed': return '未处理';
    case 'rejected': return `被拒${reason ? `：${reason}` : ''}`;
    default: return String(status);
  }
}

export function claimsText(claims: unknown): string {
  const arr = Array.isArray(claims) ? (claims as Claim[]) : [];
  if (!arr.length) return '无共识';
  return arr.map(c => `${c.text}${c.refs && c.refs.length ? ' ' + c.refs.join(' ') : ''}`).join('；');
}

export function formatEvent(e: BoardEvent, state: MeetingState): string {
  const id = `[${e.id}]`;
  switch (e.type) {
    case 'round_marker':
      return `— ${String(e.text ?? `第 ${e.round} 轮开始。`)} —`;
    case 'system_start':
    case 'system_notice':
    case 'system_terminate':
    case 'empty_round':
    case 'rule_effective':
    case 'ask_expired':
      return `${id} [系统] ${String(e.text ?? '')}`;
    case 'speak': {
      if (e.status === 'rejected') return `${id} [系统] 发言被拒：原因=${e.reason}。原文=${String(e.content ?? '')}。不生效。提议者=${e.actor}。`;
      if (e.status === 'unprocessed') return `${id} [系统] 未处理：${e.actor} 的发言在会议终止后提交，未校验。原文=${String(e.content ?? '')}`;
      return `${id} [席位 ${e.actor}] 发言：${String(e.content ?? '')}`;
    }
    case 'invite': {
      const orig = `缺口：${e.gap ?? ''}；为什么现有覆盖不了：${e.whyNotCovered ?? ''}；建议模型：${e.suggestedModel ?? 'null'}`;
      const mLabel = modelLabel(state, e.modelId) || String(e.modelName ?? '');
      if (e.status === 'applied') return `${id} [席位 ${e.actor}] 提议拉人（已生效）：${orig}；结果=${e.seatId} 加入（模型 ${mLabel}）`;
      if (e.status === 'pending') return `${id} [席位 ${e.actor}] 提议拉人（待附议，需 ${e.thresholdAtOpen ?? state.config.inviteEndorsementThreshold} 个其他在场席位附议）：${orig}；预期模型=${mLabel}`;
      if (e.status === 'lapsed') return `${id} [系统] 拉人提议失效：${e.lapseReason ?? '提议者已离开'}；原文保留。提议者=${e.actor}；原文=${orig}`;
      if (e.status === 'unprocessed') return `${id} [系统] 未处理：${e.actor} 的拉人提议在会议终止后提交，未校验。原文=${orig}`;
      return `${id} [系统] 拉人提议被拒：原因=${e.reason}。提议原文=${orig}。不生效。提议者=${e.actor}。`;
    }
    case 'seat_joined':
      return `${id} [系统] 席位 ${e.seatId} 加入圆桌（模型 ${modelLabel(state, e.modelId) || String(e.modelName ?? '')}，由 ${e.by} 拉入），下一轮开始行动。`;
    case 'kick': {
      const orig = `目标：${e.target ?? ''}；理由：${e.kickReason ?? ''}；补位方案：${e.replacementPlan ?? ''}`;
      if (e.status === 'pending') return `${id} [席位 ${e.actor}] 提议踢人（待附议，需 ${e.thresholdAtOpen ?? state.config.kickEndorsementThreshold} 个其他在场席位附议）：${orig}`;
      if (e.status === 'applied') return `${id} [席位 ${e.actor}] 提议踢人（已生效）：${orig}`;
      if (e.status === 'lapsed') return `${id} [系统] 踢人提议失效：${e.lapseReason ?? '会议终止'}；原文保留。提议者=${e.actor}；原文=${orig}`;
      if (e.status === 'unprocessed') return `${id} [系统] 未处理：${e.actor} 的踢人提议在会议终止后提交，未校验。原文=${orig}`;
      return `${id} [系统] 踢人提议被拒：原因=${e.reason}。提议原文=${orig}。不生效。提议者=${e.actor}。`;
    }
    case 'seat_left':
      return `${id} [系统] 席位 ${e.seatId} 离开圆桌（被 ${e.by} 踢出）：理由=${e.kickReason ?? ''}；补位方案=${e.replacementPlan ?? ''}。空椅保留，历史不删。`;
    case 'rule_proposal': {
      const base = `规则=${e.rule}；改动=${String(e.change)}；理由=${e.rationale ?? ''}`;
      if (e.status === 'open') return `${id} [席位 ${e.actor}] 规则提案（待议，需 ${e.thresholdAtOpen ?? state.config.ruleProposalThreshold} 个其他在场席位附议）：${base}`;
      if (e.status === 'queued') return `${id} [席位 ${e.actor}] 规则提案（排队中，进入待议队列，不阻塞当前轮）：${base}`;
      if (e.status === 'effective') return `${id} [席位 ${e.actor}] 规则提案（已生效）：${base}`;
      if (e.status === 'lapsed') return `${id} [系统] 规则提案失效：${e.lapseReason ?? ''}；原文保留。提议者=${e.actor}；${base}`;
      if (e.status === 'unprocessed') return `${id} [系统] 未处理：${e.actor} 的规则提案在会议终止后提交，未校验。原文=${base}`;
      return `${id} [系统] 规则提案被拒：原因=${e.reason}。原文=${base}。不生效。提议者=${e.actor}。`;
    }
    case 'ask_user': {
      const base = `问题=${e.question ?? ''}；为什么只有用户能答=${e.whyOnlyUser ?? ''}`;
      if (e.status === 'rejected') return `${id} [系统] 提问被拒：原因=${e.reason}。原文=${base}。不生效。提议者=${e.actor}。`;
      if (e.status === 'unprocessed') return `${id} [系统] 未处理：${e.actor} 的提问在会议终止后提交，未校验。原文=${base}`;
      const st = askStatusLabel(e.status);
      return `${id} [席位 ${e.actor}] 问用户：${e.question ?? ''}；为什么只有用户能答=${e.whyOnlyUser ?? ''}；状态=${st}`;
    }
    case 'chair_input': {
      const to = e.to === 'all' ? '致全员' : `致 ${String(e.to)}`;
      const reply = e.replyTo ? `（回复 ${String(e.replyTo)}）` : '';
      return `${id} [主席输入] ${to}：${String(e.text ?? '')}${reply}`;
    }
    case 'propose_stop': {
      const base = `理由=${e.stopReason ?? ''}；共识摘要=${claimsText(e.claims)}`;
      if (e.status === 'open') return `${id} [席位 ${e.actor}] 提议停止：${base}；状态=待附议`;
      if (e.status === 'effective') return `${id} [席位 ${e.actor}] 提议停止（已生效）：${base}`;
      if (e.status === 'lapsed') return `${id} [系统] 停止提议失效：${e.lapseReason ?? ''}；原文保留。提议者=${e.actor}；${base}`;
      if (e.status === 'unprocessed') return `${id} [系统] 未处理：${e.actor} 的停止提议在会议终止后提交，未校验。原文=${base}`;
      return `${id} [系统] 停止提议被拒：原因=${e.reason}。原文=${base}。不生效。提议者=${e.actor}。`;
    }
    case 'endorse': {
      if (e.status === 'rejected') return `${id} [系统] 附议被拒：原因=${e.reason}。附议者=${e.actor}；目标=${e.targetEvent}。不生效。`;
      if (e.status === 'unprocessed') return `${id} [系统] 未处理：${e.actor} 的附议在会议终止后提交，未校验。目标=${e.targetEvent}`;
      return `${id} [席位 ${e.actor}] 附议：目标=${e.targetEvent}；状态=已记录`;
    }
    case 'tool_call': {
      if (e.status === 'rejected') return `${id} [系统] 工具调用被拒：原因=${e.reason}。提议者=${e.actor}；工具=${e.tool}。不生效。`;
      if (e.status === 'unprocessed') return `${id} [系统] 未处理：${e.actor} 的工具调用在会议终止后提交。工具=${e.tool}`;
      return `${id} [席位 ${e.actor}] 调用工具 ${e.tool}：${e.argsSummary ?? ''}`;
    }
    case 'tool_result':
      return `${id} [系统] 工具结果（${e.forEvent}，${e.tool}）：${e.output ?? ''}`;
    case 'capability_change':
    case 'config_change':
      return `${id} [系统] ${String(e.text ?? '')}`;
    case 'rejected_action': {
      if (e.status === 'unprocessed') return `${id} [系统] 未处理：${e.actor} 的动作在会议终止后提交，未校验。`;
      return `${id} [系统] 动作被拒：原因=${e.reason}。提议者=${e.actor}；动作=${e.actionType || '未知'}；原文=${e.raw ?? ''}。不生效。`;
    }
    default:
      return `${id} [系统] ${String(e.type)}`;
  }
}

/** 折叠成「前情提要」的一句话一条 */
export function summarizeEvent(e: BoardEvent, _state: MeetingState): string {
  const t = (s: unknown, n = 36) => {
    const x = String(s ?? '').replace(/\s+/g, ' ');
    return x.length > n ? x.slice(0, n) + '…' : x;
  };
  switch (e.type) {
    case 'round_marker': return '';
    case 'speak':
      return `[${e.id}] ${e.actor} 发言：${t(e.content)}${e.status === 'rejected' ? '（被拒）' : e.status === 'unprocessed' ? '（未处理）' : ''}`;
    case 'invite':
      return `[${e.id}] ${e.actor} 拉人${e.status === 'applied' ? `成功（${e.seatId}，${e.modelName}）` : e.status === 'rejected' ? `被拒（${e.reason}）` : e.status === 'pending' ? '待附议' : e.status === 'lapsed' ? '失效' : '未处理'}`;
    case 'seat_joined':
      return `[${e.id}] ${e.seatId} 加入（${e.modelName}，${e.by} 拉入）`;
    case 'kick':
      return `[${e.id}] ${e.actor} 踢人${e.status === 'applied' ? `：${e.target}` : e.status === 'rejected' ? `被拒（${e.reason}）` : '未处理'}`;
    case 'seat_left':
      return `[${e.id}] ${e.seatId} 被 ${e.by} 踢出`;
    case 'rule_proposal':
      return `[${e.id}] ${e.actor} 规则提案 ${e.rule}=${String(e.change)}（${ruleStatusLabel(e.status, String(e.reason ?? ''))}）`;
    case 'rule_effective':
      return `[${e.id}] 规则生效 ${e.rule}=${String(e.change)}`;
    case 'ask_user':
      return `[${e.id}] ${e.actor} 问用户：${t(e.question)}（${askStatusLabel(e.status, String(e.reason ?? ''))}）`;
    case 'ask_expired':
      return `[${e.id}] 用户留言 ${e.askId} 过期（未决）`;
    case 'chair_input':
      return `[${e.id}] 主席输入${e.to === 'all' ? '（致全员）' : `（致 ${e.to}）`}：${t(e.text)}`;
    case 'propose_stop':
      return `[${e.id}] ${e.actor} 提议停止（${stopStatusLabel(e.status, String(e.reason ?? ''))}）`;
    case 'endorse':
      return `[${e.id}] ${e.actor} 附议 ${e.targetEvent}${e.status === 'rejected' ? `（被拒：${e.reason}）` : e.status === 'unprocessed' ? '（未处理）' : ''}`;
    case 'tool_call':
      return `[${e.id}] ${e.actor} 调用工具 ${e.tool}${e.status === 'rejected' ? `（被拒：${e.reason}）` : ''}`;
    case 'tool_result':
      return `[${e.id}] 工具结果（${e.tool}）：${t(e.output)}`;
    case 'capability_change':
    case 'config_change':
      return `[${e.id}] ${t(e.text, 48)}`;
    case 'empty_round':
      return `[${e.id}] 第 ${e.round} 轮全员沉默，无有效动作`;
    case 'system_start':
    case 'system_terminate':
    case 'system_notice':
      return `[${e.id}] ${t(e.text, 48)}`;
    case 'rejected_action':
      return `[${e.id}] ${e.actor} 的动作被拒（${e.reason}）`;
    default:
      return `[${e.id}] ${String(e.type)}`;
  }
}

/** 留言板筛选分类 */
export function eventCategory(e: BoardEvent): 'speak' | 'seats' | 'rules' | 'user' | 'stop' | 'other' {
  switch (e.type) {
    case 'speak': return e.status === 'rejected' ? 'speak' : 'speak';
    case 'invite': case 'seat_joined': case 'kick': case 'seat_left': case 'capability_change': case 'config_change': case 'tool_call': case 'tool_result': return 'seats';
    case 'rule_proposal': case 'rule_effective': return 'rules';
    case 'ask_user': case 'ask_expired': case 'chair_input': return 'user';
    case 'propose_stop': case 'endorse': return 'stop';
    case 'system_terminate': return e.reason === 'stop_proposal' ? 'stop' : 'seats';
    default: return 'other';
  }
}
