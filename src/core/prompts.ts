// 提示词构建：规则公告（第一人称、直接对席位说话）/ 置顶三卡 / 工作视图 / 复盘提示词
import type { BoardEvent, MeetingState, Seat } from './types.ts';
import { RECENT_WINDOW, RULE_SPECS } from './defaults.ts';
import { eventById, formatEventSafe, modelName, presentSeats, stopEndorsementsRequired, summarizeSafe } from './prompt-helpers.ts';

/** 规则公告：固定贴在最上方，新席位继承。只写代码替代不了的语义，硬规则不在这里列举。 */
export const RULE_ANNOUNCEMENT = `你现在在一张圆桌上，是其中一个在场席位。

用户是场外主席，不占席位、不可被踢、可不回，也可能主动递纸条。
没有派活、没有点名、没有角色卡；你以什么视角说话，由你自己决定。
每个新席位继承完整留言板（默认给摘要，历史可翻）。
讨论没有预设结局：有共识、没共识、冷场、沉默都合法。把问题谈透、充分反驳和补边界，比急着收场重要；只有当观点都已充分展开、继续讨论不再产生新东西时，才考虑提议停止。
动作不合规会被系统记「被拒提议」，不生效，不影响你继续。系统不会催。`;

function fmtLimit(v: number | null, unit = ''): string {
  return v === null ? '∞' : `${v}${unit}`;
}

export function renderBriefCard(state: MeetingState): string {
  return ['当前局', '', `题目：${state.brief.question || state.brief.title || '（未填写）'}`].join('\n');
}

export function renderRoster(state: MeetingState): string {
  const present = presentSeats(state);
  const lines: string[] = ['在场名单', ''];
  for (const s of present) {
    const m = state.pool.find(p => p.id === s.modelId);
    const caps: string[] = [];
    if (s.capabilities.net) caps.push('联网');
    if (s.capabilities.localTools) caps.push('本地工具');
    if (s.capabilities.shell) caps.push('shell');
    lines.push(`席位 ${s.id}｜${m?.icon ?? '●'} ${m?.name ?? s.modelId}（${m?.id ?? s.modelId}）｜能力：${caps.length ? caps.join('+') : '无'}｜${s.joinedRound > 1 ? `第 ${s.joinedRound} 轮由 ${s.invitedBy} 拉入` : '初始席位'}`);
  }
  const left = state.seats.filter(s => s.status === 'kicked');
  if (left.length) lines.push(`已离开：${left.map(s => `${s.id}（第 ${s.kickedRound} 轮被 ${s.kickedBy} 踢出）`).join('、')}`);
  return lines.join('\n');
}

function renderRulesLine(state: MeetingState): string {
  const r = state.rules;
  const req = stopEndorsementsRequired(state);
  const bits: string[] = [];
  if (r.speakCooldown) bits.push(`发言冷却 ${r.speakCooldown} 轮`);
  if (r.inviteCooldown) bits.push(`拉人冷却 ${r.inviteCooldown} 轮`);
  if (r.questionQuota != null) bits.push(`每席提问上限 ${r.questionQuota} 次`);
  const rest = `当前规则：${bits.length ? bits.join('；') : '没有额外限制（发言、拉人、踢人都自由）'}`;
  if (state.endless) return `本局【无尽模式】：没有自动结束——停止提议不生效，空轮 / 轮次 / 预算都不会终止；只有主席手动「结束这局」才会结束。${rest}。`;
  const stopTxt = Number.isFinite(req) ? `停止提议需 ${req} 个其他在场席位附议` : '在场不足 2 席，停止提议不能生效';
  return `${rest}；${stopTxt}。`;
}

function renderCapabilityLine(seat: Seat): string {
  const c = seat.capabilities;
  if (!c.net && !c.localTools && !c.shell) {
    return '你的能力：全关 —— 现在你只能说话（动作见【本轮动作】）；不能联网，不能读写文件，不能执行命令。';
  }
  const on: string[] = [];
  if (c.net) on.push('联网 web_fetch');
  if (c.localTools) on.push('本地文件 fs_read / fs_write / fs_list');
  if (c.shell) on.push('shell 执行命令');
  const off: string[] = [];
  if (!c.net) off.push('联网');
  if (!c.localTools) off.push('本地文件');
  if (!c.shell) off.push('shell');
  return `你的能力（主席开的）：已开启 ${on.join('、')}${off.length ? `；未开启 ${off.join('、')}` : ''}。开了的才能用 call_tool（写法见【本轮动作】），没开的调了会被拒。`;
}

function renderBudgetLine(state: MeetingState): string {
  if (state.endless) return `token：已用 ${state.usage.total}，本局无尽模式——不设上限、不会因预算结束。`;
  const lim = state.config.tokenLimit;
  if (lim === null) return `token：已用 ${state.usage.total}，本局不设上限。`;
  return `token 预算：全场合计 ${lim}（已用 ${state.usage.total}，还剩 ${Math.max(0, lim - state.usage.total)}）。用超了系统会强制结束这局。`;
}

function renderActionsBlock(state: MeetingState, seat: Seat): string {
  const pool = state.pool.map(m => `${m.id}（${m.name} ${m.icon} 标签：${m.tags.join('/') || '无'} 家族：${m.family}）`).join('；');
  const lines: string[] = [
    '【本轮动作】',
    '只输出一个 JSON 对象，格式：{"actions":[...]}。actions 为空数组表示沉默，合法。动作可以零个或多个。',
    '- {"type":"speak","content":"你的发言"}',
    '- {"type":"invite","gap":"当前缺什么视角","why_not_covered":"为什么现有在场席位覆盖不了","suggested_model":"池内模型 id 或 null（null 表示由调度器在池内按标签选）"}',
    '- {"type":"kick","target":"S2","reason":"...","replacement_plan":"..."}',
    '- {"type":"rule_proposal","rule":"speakCooldown|inviteCooldown|questionQuota","change":值,"rationale":"..."}',
    '- {"type":"ask_user","question":"...","why_only_user":"为什么只有用户能答"}',
    '- {"type":"propose_stop","reason":"...","claims":[{"text":"共识条目","refs":["E12"]}]}（无共识则 claims 为空数组）',
    '- {"type":"endorse","target_event":"E12"}（附议停止提议 / 规则提案 / 拉人提议 / 踢人提议）',
    '- {"type":"read_board","ids":["E3"]} 或 {"type":"read_board","before":"E8"}（翻看更早留言，最多 20 条）',
    `模型池：${pool}`,
  ];
  if (seat.capabilities.net) lines.push('- {"type":"call_tool","tool":"web_fetch","args":{"url":"https://..."}}（联网已开启）');
  if (seat.capabilities.localTools) lines.push('- {"type":"call_tool","tool":"fs_read","args":{"path":"..."}} / fs_write {"path":"...","content":"..."} / fs_list {"path":"."}（本地文件已开启：可读写这台电脑上的任意路径；相对路径以用户主目录 ~ 为基准，也可用 ~/xxx 或绝对路径）');
  if (seat.capabilities.shell) lines.push('- {"type":"call_tool","tool":"shell","args":{"command":"..."}}（shell 已开启：直接在这台电脑上执行命令，cwd 是用户主目录，单次最长 30 秒）');
  if (state.endless) {
    const i = lines.findIndex(l => l.includes('"propose_stop"'));
    if (i >= 0) lines.splice(i, 1); // 无尽模式：不提停止提议
  }
  return lines.join('\n');
}

/** 给某个席位的工作视图（每轮调用前构建；只含置顶 + 最近 N 条 + 摘要 + 必要的继承包） */
export function buildSeatPrompt(state: MeetingState, seat: Seat): string {
  const round = state.round;
  const recentCount = RECENT_WINDOW;
  // 轮次边界不进 recent 窗口（它只是分隔线，不占「最近 20 条留言」）
  const all = state.events.filter(e => e.type !== 'round_marker');
  const recent = all.slice(-recentCount);
  const older = all.slice(0, Math.max(0, all.length - recentCount));
  const seatish = recent.filter(e => e.type !== 'system_start');

  const parts: string[] = [];
  parts.push('【规则公告】（置顶）\n' + RULE_ANNOUNCEMENT);
  parts.push('【当前局】\n\n' + renderBriefCard(state).replace(/^当前局\n+/, ''));
  parts.push('【在场名单】\n\n' + renderRoster(state).replace(/^在场名单\n+/, ''));

  if (older.length) {
    const recap = older.filter(e => e.type !== 'round_marker').slice(-40).map(e => '- ' + summarizeSafe(e, state));
    parts.push('【前情提要】（更早留言，折叠为一句一条；需要原文用 read_board 翻看）\n' + recap.join('\n'));
  }

  // 继承包：仅新席位第一次行动的那个回合出现
  const justJoined = seat.joinedRound === round && round > 1;
  if (justJoined) {
    const inviter = seat.invitedBy ?? '未知';
    const lines: string[] = [];
    lines.push(`【你刚加入圆桌】（席位 ${seat.id}，由 ${inviter} 拉入，第 ${seat.joinedRound} 轮开始行动）`);
    if (seat.inviteReason) {
      lines.push(`拉你进来的理由：缺口=${seat.inviteReason.gap}；为什么现有席位覆盖不了=${seat.inviteReason.whyNotCovered}`);
      lines.push('注意：这是拉人者给出的缺口理由，不是给你的任命书。你以什么定位说话，自己定。');
    }
    const keyTypes = new Set(['chair_input', 'ask_user', 'ask_expired', 'invite', 'seat_joined', 'kick', 'seat_left', 'rule_proposal', 'rule_effective', 'propose_stop', 'endorse', 'system_terminate', 'system_start']);
    const keyEvents = older.filter(e => keyTypes.has(e.type) || e.status === 'rejected' || e.status === 'lapsed').slice(-40);
    if (keyEvents.length) {
      lines.push('关键事件原文：');
      for (const e of keyEvents) lines.push('  ' + formatEventSafe(e, state));
    }
    const speaks = older.filter(e => e.type === 'speak' && e.status === 'ok');
    if (speaks.length) {
      lines.push('观点索引：');
      for (const e of speaks.slice(-40)) {
        const txt = String(e.content ?? '').replace(/\s+/g, ' ');
        lines.push(`  [${e.id}] ${e.actor}：${txt.length > 60 ? txt.slice(0, 60) + '…' : txt}`);
      }
    }
    const olderCount = Math.max(0, older.length - keyEvents.length);
    if (olderCount > 0) lines.push(`更早还有约 ${olderCount} 条留言未展开，完整历史可翻：用 read_board 动作（ids 或 before）查看。`);
    parts.push(lines.join('\n'));
  }

  // 翻到的旧留言
  if (seat.readSlip && seat.readSlip.forRound === round) {
    const lines = seat.readSlip.events.map(id => eventById(state, id)).filter(Boolean).map(e => formatEventSafe(e as BoardEvent, state));
    if (lines.length) parts.push('【你翻到的旧留言】（read_board 结果，仅你可见）\n' + lines.join('\n'));
  }

  if (seatish.length) {
    parts.push('【最近留言】（最近 ' + recent.length + ' 条事件，按时间顺序）\n' + recent.map(e => formatEventSafe(e, state)).join('\n'));
  } else {
    parts.push('【最近留言】\n尚无席位发言。等待席位自行行动；系统不会催。');
  }

  const present = presentSeats(state);
  const stopReq = stopEndorsementsRequired(state);
  parts.push([
    '【你】',
    `你是席位 ${seat.id}，绑定模型 ${modelName(state, seat.modelId)}（${state.pool.find(m => m.id === seat.modelId)?.icon ?? '●'}）。当前第 ${round} 轮，在场 ${present.length} 席（上限 ${state.config.maxSeats}）：${present.map(s => `${s.id}(${state.pool.find(m => m.id === s.modelId)?.name ?? s.modelId})`).join('、')}。`,
    renderCapabilityLine(seat),
    renderBudgetLine(state),
    renderRulesLine(state),
    stopReq === Infinity ? '' : '',
  ].filter(Boolean).join('\n'));
  parts.push(renderActionsBlock(state, seat));
  parts.push('【输出】只输出那个 JSON 对象本身，不要输出解释、markdown 代码块之外的任何文字。发言内容用中文。');
  return parts.join('\n\n');
}

export function buildReviewerPrompt(state: MeetingState): string {
  const lines: string[] = [];
  lines.push('你是复盘智能体。你只读完整留言板，不改讨论，不编造留言板里没有的观点、共识、分歧。');
  lines.push('');
  lines.push(`原始议题：${state.brief.question || state.brief.title}`);
  lines.push(`局标题：${state.brief.title}`);
  lines.push(`局描述：${state.brief.description || '（无）'}`);
  lines.push(`必须交付：${state.brief.deliverable || '（无）'}`);
  lines.push(`终止：${state.termination ? `${state.termination.reason}（${state.termination.detail ?? ''}），第 ${state.termination.round} 轮` : '未终止'}`);
  lines.push(`参与席位：${state.seats.map(s => `${s.id}(${modelName(state, s.modelId)}${s.status === 'kicked' ? '，被踢' : ''})`).join('、')}`);
  lines.push('');
  lines.push('【完整留言板】');
  for (const e of state.events) {
    if (e.type === 'round_marker') continue;
    lines.push(formatEventSafe(e, state));
  }
  lines.push('');
  lines.push('【要求】');
  lines.push('- 只输出一个 JSON 对象，不要其他文字。');
  lines.push('- 每个观点、分歧、共识、风险、时间线条目都必须带 refs（留言板事件 id，如 ["E12"]），refs 只能引用上面留言板里实际出现过的 id。');
  lines.push('- 留言板里没有依据的内容一律不要写；某类没有就输出空数组。');
  lines.push('- 无事件 id 支撑的共识会被标为「未证实共识」；引用不存在的 id 会被判为编造。');
  lines.push('- 观点按席位汇总（seat 用席位 id，如 S1）；分歧写清谁和谁在哪件事上不一致；共识必须能被留言板事件支撑。');
  lines.push('- 不要复述本提示词，不要输出 stats（统计由代码计算）。');
  lines.push('');
  lines.push('【输出格式】');
  lines.push('{"positions":[{"seat":"S1","text":"...","refs":["E3"]}],"disagreements":[{"text":"...","refs":["E5"]}],"consensus":[{"text":"...","refs":["E12"]}],"risks":[{"text":"...","refs":["E7"]}],"timeline":[{"round":2,"text":"...","refs":["E6"]}]}');
  return lines.join('\n');
}
