// 圆桌 —— 前端（零依赖，原生 ES module）
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const TYPE_LABELS = {
  system_start: '系统', system_terminate: '终止', system_notice: '系统', round_marker: '轮次', speak: '发言', invite: '拉人', seat_joined: '加入',
  kick: '踢人', seat_left: '离开', rule_proposal: '规则提案', rule_effective: '规则生效', ask_user: '问用户', ask_expired: '留言过期',
  chair_input: '主席输入', propose_stop: '停止提议', endorse: '附议', tool_call: '工具调用', tool_result: '工具结果',
  capability_change: '能力变更', config_change: '硬边界变更', empty_round: '空轮', rejected_action: '无效动作',
};
const STATUS_LABELS = {
  applied: '已生效', effective: '已生效', recorded: '已记录', pending: '待处理', queued: '排队中', open: '待议', rejected: '被拒',
  lapsed: '失效', unprocessed: '未处理', expired: '已过期', replied: '已注入', injected: '已注入',
};
const CAT_COLORS = { speak: '#5ac8d9', seats: '#a78bfa', rules: '#d9b45a', user: '#f08fb0', stop: '#f2994a', other: '#7a8296' };
const PALETTE = ['#5ac8d9', '#d9b45a', '#a78bfa', '#6fcf97', '#f08fb0', '#f2994a', '#7dd3fc', '#f87171', '#c084fc', '#94a3b8'];
const FILTERS = [
  { k: 'all', label: '全部' }, { k: 'speak', label: '发言' }, { k: 'seats', label: '席位变化' },
  { k: 'rules', label: '规则' }, { k: 'user', label: '用户相关' }, { k: 'stop', label: '停止相关' },
];

const app = {
  defaults: null,
  meetings: [],
  meeting: null,
  busy: false,
  rendered: {},
  route: { view: 'setup' },
  pollTimer: null,
  replaySeq: null,
  filter: 'all',
  drafts: {},
  boundsOpen: false,
  toast: null,
  toastTimer: null,
  setup: null,
  imported: false,
  polling: false,
  keyStatus: {},
  modelModal: null,
  seatSlot: null,
  capConfirm: null,
  reviewBusy: false,
  showRefs: true,
};

// ---------------- 小工具 ----------------

function trunc(s, n) { s = String(s ?? ''); return s.length > n ? s.slice(0, n) + '…' : s; }
function fmtTokens(n) { if (n == null) return '∞'; return n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n); }
function fmtDur(sec) { sec = Math.max(0, Math.floor(sec)); const m = Math.floor(sec / 60), s = sec % 60; return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`; }
function elapsedText(m) { if (!m || !m.startedAtMs) return '00:00'; const end = m.endedAtMs ?? Date.now(); return fmtDur((end - m.startedAtMs) / 1000); }
function lastSeq(m) { return m && m.events && m.events.length ? m.events[m.events.length - 1].seq : 0; }
function cutoffSeq() { const m = app.meeting; if (!m) return 0; return app.replaySeq != null ? Math.min(app.replaySeq, lastSeq(m)) : lastSeq(m); }
function paletteColor(m, modelId) { const i = m.pool.findIndex(p => p.id === modelId); return PALETTE[(i < 0 ? 0 : i) % PALETTE.length]; }
function draft(key) { return app.drafts[key] || ''; }

async function api(path, opts = {}) {
  const init = { method: opts.method || 'GET', headers: {} };
  if (opts.body !== undefined) { init.headers['content-type'] = 'application/json'; init.body = JSON.stringify(opts.body); }
  const res = await fetch(path, init);
  let data = {};
  try { data = await res.json(); } catch { /* ignore */ }
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function toast(msg) {
  app.toast = msg;
  const el = document.getElementById('toast');
  if (el) { el.textContent = msg; el.classList.add('show'); }
  clearTimeout(app.toastTimer);
  app.toastTimer = setTimeout(() => { app.toast = null; const e2 = document.getElementById('toast'); if (e2) e2.classList.remove('show'); }, 2800);
}

function captureFocus() {
  const a = document.activeElement;
  if (!a || !a.id) return null;
  return { id: a.id, start: typeof a.selectionStart === 'number' ? a.selectionStart : null, end: typeof a.selectionEnd === 'number' ? a.selectionEnd : null };
}
function restoreFocus(f) {
  if (!f) return;
  const el = document.getElementById(f.id);
  if (!el || el.disabled) return;
  try { el.focus({ preventScroll: true }); if (f.start != null && typeof el.setSelectionRange === 'function') el.setSelectionRange(f.start, f.end); } catch { /* ignore */ }
}
function flash(el) { if (!el) return; el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash'); }

// ---------------- 路由与轮询 ----------------

function parseHash() {
  const h = location.hash.replace(/^#\/?/, '');
  if (h.startsWith('m/')) {
    const parts = h.split('/');
    return { view: parts[2] === 'review' ? 'review' : 'desk', id: decodeURIComponent(parts[1] || '') };
  }
  return { view: 'setup' };
}

let navigating = 0;
async function navigate() {
  const route = parseHash();
  const prevView = app.route.view;
  app.route = route;
  const my = ++navigating;
  clearPoll();
  if (route.view === 'setup') {
    app.meeting = null; app.imported = false; app.boundsOpen = false;
    try { if (!app.defaults) app.defaults = await api('/api/defaults'); } catch { /* ignore */ }
    try { app.meetings = (await api('/api/meetings')).meetings || []; } catch { app.meetings = []; }
    if (my !== navigating) return;
    if (!app.setup || prevView !== 'setup') app.setup = initialSetup();
    await refreshKeyStatus();
    render();
    return;
  }
  if (app.imported && app.meeting && app.meeting.id === route.id) { render(); return; }
  try {
    const data = await api(`/api/meetings/${encodeURIComponent(route.id)}`);
    if (my !== navigating) return;
    app.meeting = data.meeting; app.busy = !!data.busy; app.rendered = data.rendered || {};
    app.replaySeq = app.meeting.phase === 'ended' ? lastSeq(app.meeting) : null;
    app.filter = 'all'; app.imported = false; app.boundsOpen = false;
    try { app.meetings = (await api('/api/meetings')).meetings || []; } catch { /* ignore */ }
    render();
    startPollingIfNeeded();
  } catch (e) {
    if (my !== navigating) return;
    document.getElementById('app').innerHTML = `<div class="empty-state">找不到这局会议（${esc(e.message)}）。<a href="#/">返回场边</a></div>`;
  }
}

function clearPoll() { if (app.pollTimer) { clearInterval(app.pollTimer); app.pollTimer = null; } }
function startPollingIfNeeded() {
  clearPoll();
  const m = app.meeting;
  if (!m || app.imported) return;
  if (m.phase === 'running' || app.busy || (m.phase === 'ended' && !m.review)) {
    app.pollTimer = setInterval(() => pollOnce(), 500);
  }
}

async function pollOnce(force = false) {
  if (app.polling || !app.meeting || app.imported) return;
  app.polling = true;
  try {
    const data = await api(`/api/meetings/${encodeURIComponent(app.meeting.id)}`);
    const changed = force || JSON.stringify(data.meeting) !== JSON.stringify(app.meeting) || !!data.busy !== app.busy;
    if (changed) {
      const wasRunning = app.meeting.phase === 'running';
      app.meeting = data.meeting; app.busy = !!data.busy; app.rendered = data.rendered || app.rendered;
      if (app.meeting.phase === 'ended' && (app.replaySeq == null || wasRunning)) app.replaySeq = lastSeq(app.meeting);
      if (!app.boundsOpen) render();
    }
    const m = app.meeting;
    if (m.phase !== 'running' && !app.busy && !(m.phase === 'ended' && !m.review)) clearPoll();
  } catch { /* ignore */ }
  app.polling = false;
}

// ---------------- 渲染入口 ----------------

function sidebarHTML() {
  const list = app.meetings || [];
  const activeId = app.route.view === 'setup' ? null : app.route.id;
  return `<aside class="sidebar">
    <div class="sb-top"><a class="brand" href="#/">圆桌</a></div>
    <button class="btn primary sb-new" data-action="new-meeting">＋ 新开一局</button>
    <div class="sb-list">
      ${list.length ? list.map(mm => {
        const cur = (app.meeting && app.meeting.id === mm.id) ? app.meeting : null;
        const round = cur ? cur.round : mm.round;
        const seats = cur ? cur.seats.length : mm.seats;
        const ended = cur ? !!cur.termination : !!mm.termination;
        return `<div class="sb-item ${mm.id === activeId ? 'active' : ''}">
          <a class="sb-link" href="#/m/${esc(mm.id)}">
            <div class="sb-title">${esc((cur ? cur.brief.title : mm.title) || '未命名局')}</div>
            <div class="sb-meta">${round} 轮 · ${seats} 席 · ${ended ? '已结束' : '进行中'}</div>
          </a>
          <button class="sb-del" data-action="delete-meeting" data-id="${esc(mm.id)}" title="删除这一局">×</button>
        </div>`;
      }).join('') : '<div class="sb-empty">还没有局</div>'}
    </div>
  </aside>`;
}

function render() {
  const el = document.getElementById('app');
  const focus = captureFocus();
  const prevBoard = document.getElementById('recent-list');
  const pinnedBottom = prevBoard ? (prevBoard.scrollHeight - prevBoard.scrollTop - prevBoard.clientHeight < 80) : true;
  el.innerHTML = `<div class="app-shell">${sidebarHTML()}<main class="main-col" id="main-col"></main></div>`;
  const view = document.getElementById('main-col');
  if (app.route.view === 'setup') renderSetup(view);
  else if (!app.meeting) view.innerHTML = '<div class="loading">加载中…</div>';
  else if (app.route.view === 'review') renderReview(view);
  else renderDesk(view);
  restoreFocus(focus);
  if (pinnedBottom && app.route.view === 'desk') {
    const b = document.getElementById('recent-list');
    if (b) b.scrollTop = b.scrollHeight;
  }
}

// ---------------- 硬边界表单（设置页与弹窗共用） ----------------

function boundsFieldsHTML(cfg, prefix) {
  const d = app.defaults;
  return Object.entries(d.configFields).map(([key, spec]) => {
    const val = cfg[key];
    if (spec.kind === 'half') {
      const opts = ['half', 1, 2, 3, 4, 5];
      const cur = val === 'half' ? 'half' : String(val);
      if (!opts.map(String).includes(cur)) opts.push(cur);
      return `<div class="bfield"><label for="${prefix}-${key}">${esc(spec.label)}</label>
        <select id="${prefix}-${key}">${opts.map(o => `<option value="${esc(o)}" ${String(o) === cur ? 'selected' : ''}>${o === 'half' ? '在场半数向上取整（ceil(在场/2)）' : `固定 ${o} 个其他席位`}</option>`).join('')}</select>
        <span class="hint">停止提议需要「其他在场席位」附议的数量；单席永远不可停止；硬规则，不可提案修改。</span></div>`;
    }
    if (spec.kind === 'int|null') {
      const inf = val === null;
      const needConfirm = key === 'tokenLimit' || key === 'timeLimitSec';
      return `<div class="bfield"><label for="${prefix}-${key}">${esc(spec.label)}</label><div class="row">
        <input type="number" id="${prefix}-${key}" value="${inf ? '' : esc(val)}" placeholder="∞" min="${spec.min}" max="${spec.max}" ${inf ? 'disabled' : ''}>
        <label class="cap-chk"><input type="checkbox" id="${prefix}-inf-${key}" data-inf-for="${prefix}-${key}" ${inf ? 'checked' : ''}> ${needConfirm ? '设为 ∞（显式确认）' : '无限'}</label>
      </div><span class="hint">${needConfirm ? '默认显示已用，不显示倒计时；设为 ∞ 视为确认不设上限。' : '留空 = 无限。'}</span></div>`;
    }
    return `<div class="bfield"><label for="${prefix}-${key}">${esc(spec.label)}</label><input type="number" id="${prefix}-${key}" value="${esc(val)}" min="${spec.min}" max="${spec.max}"></div>`;
  }).join('');
}

function collectBounds(prefix) {
  const d = app.defaults; const out = {}; const errors = [];
  for (const [key, spec] of Object.entries(d.configFields)) {
    if (spec.kind === 'half') {
      const el = document.getElementById(`${prefix}-${key}`);
      out[key] = el && el.value === 'half' ? 'half' : Number(el ? el.value : 0);
      continue;
    }
    if (spec.kind === 'int|null') {
      const inf = document.getElementById(`${prefix}-inf-${key}`);
      if (inf && inf.checked) { out[key] = null; continue; }
      const raw = (document.getElementById(`${prefix}-${key}`) || {}).value ?? '';
      const n = Number(raw);
      if (raw === '' || !Number.isInteger(n)) { errors.push(`${spec.label} 需为整数或勾选无限`); continue; }
      out[key] = n; continue;
    }
    const raw = (document.getElementById(`${prefix}-${key}`) || {}).value ?? '';
    const n = Number(raw);
    if (raw === '' || !Number.isInteger(n)) { errors.push(`${spec.label} 需为整数`); continue; }
    out[key] = n;
  }
  return { out, errors };
}

// ---------------- 设置页 ----------------

function initialSetup() {
  const d = app.defaults;
  return {
    brief: { title: '', description: '', question: '', deliverable: '', stakes: '' },
    pool: d.pool.map(p => ({ ...p, tags: [...(p.tags || [])] })),
    seedModelId: d.pool[0] ? d.pool[0].id : '',
    initialSeats: [],
    reviewModelId: '',
    driverKind: 'live',
    endless: false,
    config: { ...d.config },
  };
}

function syncSetupFromDOM() {
  const s = app.setup; if (!s) return;
  for (const el of $$('[data-setup]')) {
    const key = el.dataset.setup;
    const parts = key.split('.');
    if (parts.length === 2) s[parts[0]][parts[1]] = el.value;
    else s[key] = el.value;
  }
  // 硬边界表单同步，避免重渲染冲掉未保存的编辑
  if (document.getElementById('su-cfg-maxSeats')) {
    const { out, errors } = collectBounds('su-cfg');
    if (!errors.length) Object.assign(s.config, out);
  }
}

// —— 圆桌舞台与模型 logo ——

function modelLogo(p, color, cls = '') {
  return `<div class="model-logo ${cls}" style="--c:${color}"><span class="ml-icon">${esc(p.icon || '●')}</span><span class="ml-name">${esc(p.name || p.id)}</span></div>`;
}

function tableStageHTML(s) {
  const seed = s.pool.find(p => p.id === s.seedModelId) || s.pool[0];
  const maxSeats = Math.max(2, Math.min(s.config.maxSeats || 6, 16));
  const extra = s.initialSeats || [];
  const occupied = [seed ? seed.id : null, ...extra].slice(0, maxSeats);
  const slots = [];
  for (let i = 0; i < maxSeats; i++) {
    const a = (-90 + i * 360 / maxSeats) * Math.PI / 180;
    slots.push({ x: 50 + 37 * Math.cos(a), y: 50 + 33 * Math.sin(a) });
  }
  const placedCount = occupied.filter(Boolean).length;
  const seatHtml = slots.map((sl, i) => {
    const mid = occupied[i];
    if (mid) {
      const model = s.pool.find(p => p.id === mid);
      if (!model) return '';
      const color = paletteColor(s, model.id);
      if (i === 0) {
        return `<div class="seat-slot seed" style="left:${sl.x}%;top:${sl.y}%">${modelLogo(model, color, 'seed')}</div>`;
      }
      return `<div class="seat-slot occupied" style="left:${sl.x}%;top:${sl.y}%">${modelLogo(model, color)}<button class="seat-remove" data-action="remove-seat" data-slot="${i}" title="移除此席位">×</button></div>`;
    }
    return `<div class="seat-slot empty clickable" style="left:${sl.x}%;top:${sl.y}%" data-action="add-seat" title="点这里放一个模型上桌（开局预置席位）"><span class="slot-plus">＋</span></div>`;
  }).join('');
  return `<div class="table-stage">
    <div class="table-ellipse"></div>
    <div class="table-center">
      <div class="tc-title">${esc(trunc(s.brief.title || s.brief.question || '新的一局', 18))}</div>
      <div class="tc-sub">${maxSeats} 席圆桌 · 开局已放 ${placedCount} 席</div>
    </div>
    ${seatHtml}
    <div class="stage-hint">点空位摆上模型；空着的位置，等它们自己拉人。</div>
  </div>`;
}

function poolStripHTML(s) {
  const items = s.pool.map((p, i) => {
    const color = paletteColor(s, p.id);
    const isSeed = p.id === s.seedModelId;
    return `<div class="pool-chip ${isSeed ? 'is-seed' : ''}" data-action="set-seed" data-id="${esc(p.id)}" title="点它坐主位">
      <div class="pc-logo" style="--c:${color}"><span>${esc(p.icon || '●')}</span></div>
      <div class="pc-name">${esc(p.name || p.id)}</div>
      ${p.provider === 'mock' ? '<div class="pc-tag">演示</div>' : '<div class="pc-tag live">真实</div>'}
      ${isSeed ? '<div class="pc-badge">主位</div>' : ''}
      <div class="pc-tools">
        <button class="btn sm ghost" data-action="edit-model" data-idx="${i}" title="编辑">✎</button>
        <button class="btn sm ghost" data-action="remove-model" data-idx="${i}" title="移除">×</button>
      </div>
    </div>`;
  }).join('');
  return `<div class="setup-card pool-card">
    <h3>桌边的模型</h3>
    <div class="pool-strip">
      ${items}
      <div class="pool-chip add" data-action="add-model" title="添加模型"><div class="pc-logo add"><span>＋</span></div><div class="pc-name">加模型</div></div>
    </div>
    <div class="hint">点一个模型坐主位；也可以点上面的空位再放几个。</div>
  </div>`;
}

function promptInputHTML(s) {
  return `<div class="setup-card prompt-card">
    <h3>跟他们说点啥</h3>
    <textarea data-setup="brief.question" rows="3" placeholder="随便说点什么，比如：&#10;公司要裁掉你们三个里的一个，你们自己商量&#10;三个和尚怎么分一桶水？">${esc(s.brief.question)}</textarea>
    <div class="hint">一句话或一段都行；空着也行，让它们自己聊。</div>
  </div>`;
}

function driverReviewHTML(s) {
  const reviewOpts = [['', '跟随主位席位（默认）']].concat(s.pool.map(p => [p.id, `${p.icon} ${p.name}`]));
  return `<div class="setup-card">
    <h3>复盘由谁写</h3>
    <div class="form-grid">
      <div class="form-field full"><label>复盘模型</label>
        <select data-setup="reviewModelId">
          ${reviewOpts.map(([v, l]) => `<option value="${esc(v)}" ${String(s.reviewModelId || '') === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}
        </select>
        <span class="hint">复盘模型负责写观点 / 分歧 / 共识，引用会被代码逐条校验。</span>
      </div>
    </div>
  </div>`;
}

function keyNamesFor(s) {
  const names = new Set();
  for (const p of s.pool) {
    if (p.provider === 'mock') continue;
    names.add(p.keyEnv && p.keyEnv.trim() ? p.keyEnv.trim().toUpperCase() : (p.provider === 'anthropic' ? 'ANTHROPIC_API_KEY' : 'OPENAI_API_KEY'));
  }
  return [...names];
}

function friendlyKeyName(name) {
  const preset = (app.defaults && app.defaults.livePreset) || [];
  const hit = preset.find(x => x.keyEnv && x.keyEnv.toUpperCase() === name);
  return hit ? hit.name : name;
}

function keysCardHTML(s) {
  const names = keyNamesFor(s);
  if (!names.length) return '';
  const rows = names.map(name => {
    const st = (app.keyStatus && app.keyStatus[name]) || { set: false, source: null };
    const chip = st.set
      ? `<span class="status-chip st-good">${st.source === 'ui' ? '已设置（页面保存）' : '已设置（环境变量 / .env）'}</span>`
      : '<span class="status-chip st-warn">未设置</span>';
    const val = draft('key:' + name);
    return `<div class="key-row">
      <div class="key-name"><b>${esc(friendlyKeyName(name))}</b> <code>${esc(name)}</code></div>
      ${chip}
      <input type="password" data-draft="key:${esc(name)}" placeholder="粘贴密钥…" value="${esc(val)}" autocomplete="off">
      <button class="btn sm primary" data-action="save-key" data-name="${esc(name)}">保存</button>
      <button class="btn sm ghost" data-action="clear-key" data-name="${esc(name)}" ${st.set ? '' : 'disabled'}>清除</button>
    </div>`;
  }).join('');
  return `<div class="setup-card keys-card">
    <h3>模型密钥</h3>
    ${rows}
    <div class="hint">密钥只存在本机 <code>data/secrets.json</code>，不会进回放、也不回显给页面；也可以继续写 <code>.env</code>。保存后可在「编辑模型」里点「测试连通」。</div>
  </div>`;
}

function boundsCardHTML(s) {
  return `<details class="setup-card bounds-card">
    <summary>硬边界（高级）—— 席位提议改不了这些</summary>
    <div class="bounds-grid">${boundsFieldsHTML(s.config, 'su-cfg')}</div>
  </details>`;
}

function meetingsListHTML() {
  return `<div class="setup-card" style="margin-top:18px">
    <h3>以前的局</h3>
    ${app.meetings.length ? `<div class="meetings-list">${app.meetings.map(mm => `<div class="meeting-row">
        <span class="m-title">${esc(mm.title)}</span>
        <span class="muted">${esc(String(mm.createdAt || '').slice(0, 16).replace('T', ' '))}</span>
        <span class="muted">R${mm.round} · ${mm.seats} 席</span>
        <span class="status-chip ${mm.termination ? 'st-dim' : 'st-good'}">${mm.termination ? '已终止' : '进行中'}</span>
        <a class="btn sm" href="#/m/${esc(mm.id)}">${mm.hasReview ? '回放 / 复盘' : '进入'}</a>
        <button class="btn sm ghost" data-action="delete-meeting" data-id="${esc(mm.id)}">删</button>
      </div>`).join('')}</div>` : '<div class="muted" style="color:var(--muted);font-size:12px">还没有。开第一桌吧。</div>'}
  </div>`;
}

function modelModalHTML(s) {
  const mm = app.modelModal; if (!mm) return '';
  const draft = mm.draft;
  const isEdit = mm.mode === 'edit';
  // 预设按 id 去重（defaults.pool 和 livePreset 里有重复条目）
  const seen = new Set(); const presets = [];
  for (const p of [...((app.defaults && app.defaults.livePreset) || []), ...((app.defaults && app.defaults.pool) || [])]) {
    if (seen.has(p.id)) continue; seen.add(p.id); presets.push(p);
  }
  const presetGrid = presets.map(p => {
    const inPool = s.pool.some(x => x.id === p.id);
    const color = paletteColor(s, p.id);
    return `<button class="preset-chip ${inPool ? 'disabled' : ''}" data-action="pick-preset" data-id="${esc(p.id)}" ${inPool ? 'disabled' : ''} title="${inPool ? '已经在桌边了' : '点击加入'}">
      <div class="pc-logo" style="--c:${color}"><span>${esc(p.icon || '●')}</span></div>
      <div class="pc-name">${esc(p.name)}</div>
    </button>`;
  }).join('');
  const providerOpts = ['openai-compatible', 'anthropic'].map(v => `<option value="${v}" ${draft.provider === v ? 'selected' : ''}>${v === 'openai-compatible' ? 'OpenAI 兼容' : 'Anthropic'}</option>`).join('');
  const testBtn = draft.provider === 'mock'
    ? '<span class="hint">演示模型不需要测试</span>'
    : `<button class="btn sm" data-action="test-key" ${mm.test === 'running' ? 'disabled' : ''}>${mm.test === 'running' ? '测试中…' : '测试连通'}</button>`;
  const testResult = mm.test && mm.test !== 'running'
    ? `<div class="test-result ${mm.test === 'ok' ? 'ok' : 'fail'}">${mm.test === 'ok' ? `✓ 连通（${mm.testMs ?? '?'}ms）` : `✗ ${esc(mm.testMsg || '失败')}`}</div>`
    : '';
  return `<div class="modal-backdrop" data-action="close-model">
    <div class="modal">
      <h3>${isEdit ? '编辑模型' : '加模型'}</h3>
      <div class="sub">${isEdit ? '改完点保存。' : '点一个现成的直接加；或者展开下面自己填。'}</div>
      <div class="preset-grid">${presetGrid}</div>
      <details class="adv-form" ${(isEdit || mm.advOpen) ? 'open' : ''}>
        <summary>自己填一个</summary>
        <div class="form-grid">
          <div class="form-field"><label>显示名</label><input data-mm="name" value="${esc(draft.name)}" placeholder="比如：聚合模型"></div>
          <div class="form-field"><label>接口模型名</label><input data-mm="apiModel" value="${esc(draft.apiModel || '')}" placeholder="比如 deepseek-flash"></div>
          <div class="form-field"><label>接口地址</label><input data-mm="baseUrl" value="${esc(draft.baseUrl || '')}" placeholder="比如 https://api.zhenapi.net/v1"></div>
          <div class="form-field"><label>接口类型</label><select data-mm="provider">${providerOpts}</select></div>
          <div class="form-field"><label>密钥变量名</label><input data-mm="keyEnv" value="${esc(draft.keyEnv || '')}" placeholder="ZHENAPI_API_KEY"></div>
          <div class="form-field"><label>图标</label><input data-mm="icon" value="${esc(draft.icon)}" placeholder="一个字符，比如 ✺"></div>
        </div>
        <div class="gw-lookup">
          <button class="btn sm" data-action="fetch-models" ${mm.gwLoading ? 'disabled' : ''}>${mm.gwLoading ? '拉取中…' : '拉取模型列表'}</button>
          <span class="hint">填好接口地址 + 密钥变量名，点这里把这个网关下的模型全拉出来，点一个填进「接口模型名」。</span>
          ${mm.gwError ? `<div class="test-result fail">✗ ${esc(mm.gwError)}</div>` : ''}
          ${mm.gwModels && mm.gwModels.length ? `<div class="gw-models">${mm.gwModels.map(id => `<button class="gw-model ${draft.apiModel === id ? 'on' : ''}" data-action="pick-gw-model" data-id="${esc(id)}">${esc(id)}</button>`).join('')}</div>` : ''}
        </div>
      </details>
      <div class="modal-test">${testBtn} ${testResult}</div>
      <div class="modal-actions">
        ${isEdit ? '<button class="btn danger" data-action="confirm-remove-model">删除</button>' : ''}
        <button class="btn ghost" data-action="close-model">取消</button>
        <button class="btn primary" data-action="save-model">${isEdit ? '保存' : '添加'}</button>
      </div>
    </div>
  </div>`;
}

function seatModalHTML(s) {
  if (app.seatSlot == null) return '';
  const used = new Set([s.seedModelId, ...(s.initialSeats || [])].filter(Boolean));
  const candidates = s.pool.filter(p => !used.has(p.id));
  return `<div class="modal-backdrop" data-action="close-seat">
    <div class="modal">
      <h3>选一个模型坐这个席位</h3>
      <div class="sub">点一个模型放到这个位置。</div>
      <div class="preset-grid">
        ${candidates.length ? candidates.map(p => `<button class="preset-chip" data-action="pick-seat" data-id="${esc(p.id)}">
          <div class="pc-logo" style="--c:${paletteColor(s, p.id)}"><span>${esc(p.icon || '●')}</span></div>
          <div class="pc-name">${esc(p.name)}</div>
          ${p.provider === 'mock' ? '<div class="pc-tag">演示</div>' : '<div class="pc-tag live">真实</div>'}
        </button>`).join('') : '<div class="muted" style="grid-column:1/-1">池内模型都上桌了——先去「加模型」。</div>'}
      </div>
      <div class="modal-actions"><button class="btn ghost" data-action="close-seat">取消</button></div>
    </div>
  </div>`;
}

function budgetHTML(s) {
  return `<div class="budget-row">
    <label>最多 <input id="budget-seats" type="number" min="2" max="16" value="${esc(s.config.maxSeats ?? 8)}"> 席</label>
    <label>最多 <input id="budget-tokens" type="number" min="1" placeholder="不限" value="${s.config.tokenLimit == null ? '' : esc(s.config.tokenLimit)}" ${s.endless ? 'disabled' : ''}> token</label>
    <label class="endless-chk"><input type="checkbox" id="budget-endless" ${s.endless ? 'checked' : ''}> ♾ 无尽模式（停不了，只能手动关）</label>
    <span class="hint">${s.endless ? '无尽模式：没有自动结束——停止提议不生效，空轮 / 轮次 / token 都不会让它停；只有「结束这局」能关。' : '就这两件花钱的事写死在代码里：席位上限 / token 预算（留空 = 不限）。用超了自动终止。'}</span>
  </div>`;
}

function renderSetup(el) {
  const s = app.setup; const d = app.defaults;
  if (!s || !d) { el.innerHTML = '<div class="loading">加载中…</div>'; return; }
  el.innerHTML = `
  <div class="setup">
    <header class="setup-head">
      <h1>圆桌</h1>
      <div class="tagline">把几个 AI 放到同一张圆桌上。它们自己聊、自己拉人踢人，你看着就行。</div>
    </header>
    ${tableStageHTML(s)}
    ${poolStripHTML(s)}
    ${promptInputHTML(s)}
    ${budgetHTML(s)}
    <div class="setup-actions">
      <button class="btn primary big" data-action="start">开桌</button>
      <label class="btn" title="朋友发你的回放 JSON：选它就能看整局（不用 key、不用 token）">导入回放文件<input id="import-file" type="file" accept="application/json,.json" style="display:none"></label>
      <span class="hint">别人跑完点「导出」发给你的 JSON，从这里选就能看——不用 key、不用烧 token。</span>
    </div>
    ${modelModalHTML(s)}
    ${seatModalHTML(s)}
    <div id="toast" class="toast ${app.toast ? 'show' : ''}">${esc(app.toast || '')}</div>
  </div>`;
}

async function startFromSetup() {
  syncSetupFromDOM();
  const s = app.setup;
  const q = (s.brief.question || '').trim();
  if (!s.brief.title.trim()) s.brief.title = q ? trunc(q, 15) : '未命名局';
  const pool = s.pool.filter(p => p.id);
  if (!pool.length) return toast('桌边还没有模型');
  let seed = pool.find(p => p.id === s.seedModelId);
  if (!seed) { seed = pool[0]; s.seedModelId = seed.id; }
  const seatsEl = document.getElementById('budget-seats');
  if (seatsEl) {
    const n = Number(seatsEl.value);
    if (!Number.isInteger(n) || n < 2 || n > 16) return toast('席位数要 2–16 的整数');
    s.config.maxSeats = n;
  }
  const tokEl = document.getElementById('budget-tokens');
  if (tokEl) {
    const raw = tokEl.value.trim();
    if (raw === '') s.config.tokenLimit = null;
    else {
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1) return toast('token 上限要是正整数，或留空');
      s.config.tokenLimit = n;
    }
  }
  const endlessEl = document.getElementById('budget-endless');
  s.endless = !!(endlessEl && endlessEl.checked);
  const out = { ...s.config };
  const payload = { brief: s.brief, config: out, pool, seedModelId: seed.id, initialSeats: [seed.id, ...(s.initialSeats || [])], driverKind: 'live', reviewModelId: s.reviewModelId || null, endless: !!s.endless, paceMs: 250 };
  try {
    const res = await api('/api/meetings', { method: 'POST', body: payload });
    app.replaySeq = null;
    location.hash = `#/m/${res.meeting.id}`;
  } catch (e) { toast(e.message); }
}

// —— 模型弹窗与密钥的交互逻辑 ——

function openAddModel() {
  syncSetupFromDOM();
  app.modelModal = { mode: 'add', idx: null, draft: { id: '', name: '', icon: '●', tags: [], family: '', provider: 'openai-compatible', apiModel: '', baseUrl: '', keyEnv: 'ZHENAPI_API_KEY' }, test: null, bulk: { baseUrl: '', keyEnv: 'OPENAI_API_KEY', provider: 'openai-compatible', models: '', prefix: '' } };
  render();
}

function openEditModel(idx) {
  syncSetupFromDOM();
  const p = app.setup.pool[idx]; if (!p) return;
  app.modelModal = { mode: 'edit', idx, draft: { ...p, tags: [...(p.tags || [])] }, test: null };
  render();
}

async function saveModel() {
  const mm = app.modelModal; if (!mm) return;
  const d = mm.draft;
  const name = String(d.name || '').trim();
  if (!name) return toast('给模型起个名字');
  let id = String(d.id || '').trim();
  if (!id) id = ((name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'model').slice(0, 24)) + '-' + Math.random().toString(36).slice(2, 6);
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(id)) id = 'model-' + Math.random().toString(36).slice(2, 8);
  const icon = String(d.icon || '●').trim() || '●';
  const tags = Array.isArray(d.tags) ? d.tags : [];
  const provider = ['mock', 'openai-compatible', 'anthropic'].includes(d.provider) ? d.provider : 'mock';
  const model = {
    id, name, icon, tags,
    family: String(d.family || '').trim() || name,
    provider,
    apiModel: String(d.apiModel || '').trim() || undefined,
    baseUrl: String(d.baseUrl || '').trim() || undefined,
    keyEnv: String(d.keyEnv || '').trim().toUpperCase() || undefined,
  };
  const s = app.setup;
  if (mm.mode === 'edit') {
    const old = s.pool[mm.idx]; const oldId = old && old.id;
    if (s.pool.some((p, i) => p.id === id && i !== mm.idx)) return toast('这个 id 已经存在');
    s.pool[mm.idx] = model;
    if (s.seedModelId === oldId) s.seedModelId = id;
    if (s.reviewModelId === oldId) s.reviewModelId = id;
  } else {
    if (s.pool.some(p => p.id === id)) return toast('这个 id 已经存在');
    s.pool.push(model);
    if (!s.seedModelId) s.seedModelId = id;
  }
  app.modelModal = null;
  render();
  toast(mm.mode === 'edit' ? '已保存' : `已加入「${name}」`);
}

function removeModelFromPool(idx) {
  syncSetupFromDOM();
  const p = app.setup.pool[idx]; if (!p) return;
  if (!confirm(`移除模型「${p.name}」？`)) return;
  const removedId = p.id;
  app.setup.pool.splice(idx, 1);
  if (app.setup.seedModelId === removedId) app.setup.seedModelId = app.setup.pool[0] ? app.setup.pool[0].id : '';
  if (app.setup.reviewModelId === removedId) app.setup.reviewModelId = '';
  app.modelModal = null;
  render();
}

async function refreshKeyStatus() {
  const s = app.setup;
  const names = s ? keyNamesFor(s) : [];
  if (!names.length) { app.keyStatus = {}; return; }
  try {
    const res = await api('/api/keys?names=' + encodeURIComponent(names.join(',')));
    app.keyStatus = {};
    for (const k of res.keys || []) app.keyStatus[k.name] = { set: k.set, source: k.source };
  } catch { app.keyStatus = {}; }
}

async function saveKey(name) {
  const val = String(draft('key:' + name) || '').trim();
  if (!val) return toast('先粘贴密钥');
  try {
    await api('/api/keys', { method: 'POST', body: { name, value: val } });
    delete app.drafts['key:' + name];
    await refreshKeyStatus();
    render();
    toast('密钥已保存（只存本机，不会回显）');
  } catch (e) { toast(e.message); }
}

async function clearKey(name) {
  if (!confirm(`清除密钥 ${name}？`)) return;
  try {
    await api('/api/keys', { method: 'POST', body: { name, value: '' } });
    delete app.drafts['key:' + name];
    await refreshKeyStatus();
    render();
    toast('已清除');
  } catch (e) { toast(e.message); }
}

async function fetchGatewayModels() {
  const mm = app.modelModal; if (!mm) return;
  const d = mm.draft;
  if (!String(d.baseUrl || '').trim()) return toast('先填「接口地址」');
  mm.gwLoading = true; mm.gwError = ''; render();
  try {
    const res = await api('/api/gateway/models', { method: 'POST', body: { baseUrl: d.baseUrl, keyEnv: d.keyEnv, provider: d.provider } });
    mm.gwLoading = false;
    if (!res.ok) { mm.gwError = res.error || '拉取失败'; }
    else { mm.gwModels = res.models || []; if (!mm.gwModels.length) mm.gwError = '没拉到模型'; }
  } catch (e) {
    mm.gwLoading = false; mm.gwError = e.message;
  }
  render();
}

async function testModelKey() {
  const mm = app.modelModal; if (!mm) return;
  const d = mm.draft;
  if (d.provider === 'mock') return toast('演示模型不需要测试');
  if (!String(d.apiModel || '').trim()) return toast('先填「接口模型名」');
  mm.test = 'running'; mm.testMs = null; mm.testMsg = '';
  render();
  try {
    const res = await api('/api/keys/test', { method: 'POST', body: { provider: d.provider, apiModel: d.apiModel, baseUrl: d.baseUrl, keyEnv: d.keyEnv, id: d.id, name: d.name, family: d.family } });
    mm.test = res.ok ? 'ok' : 'fail';
    mm.testMs = res.ms;
    mm.testMsg = res.error || '';
  } catch (e) {
    mm.test = 'fail'; mm.testMsg = e.message;
  }
  render();
}

function bulkAddGateway() {
  const mm = app.modelModal; if (!mm) return;
  const b = mm.bulk || {};
  const models = [...new Set(String(b.models || '').split(/[,\n，]/).map(x => x.trim()).filter(Boolean))];
  if (!models.length) return toast('先填模型名列表');
  const provider = b.provider === 'anthropic' ? 'anthropic' : 'openai-compatible';
  const baseUrl = String(b.baseUrl || '').trim();
  if (baseUrl && !/^https?:\/\//.test(baseUrl)) return toast('网关地址要以 http:// 或 https:// 开头');
  const keyEnv = String(b.keyEnv || '').trim().toUpperCase() || (provider === 'anthropic' ? 'ANTHROPIC_API_KEY' : 'OPENAI_API_KEY');
  if (!/^[A-Z][A-Z0-9_]{1,63}$/.test(keyEnv)) return toast('密钥变量名只能是大写字母、数字、下划线，且以字母开头');
  const prefixRaw = String(b.prefix || '').trim();
  const hostSlug = baseUrl ? baseUrl.replace(/^https?:\/\//, '').split(/[/:?#]/)[0].replace(/[^A-Za-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '') : 'gw';
  const prefix = (prefixRaw || hostSlug || 'gw').replace(/[^A-Za-z0-9_-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  const ICONS = ['◆', '▲', '●', '◇', '★', '✦', '✿', '■'];
  let added = 0;
  for (const mn of models) {
    const slug = mn.replace(/[^A-Za-z0-9_-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 24) || 'model';
    let id = `${prefix}-${slug}`.slice(0, 32).replace(/^-|-$/g, '');
    let n = 1;
    while (app.setup.pool.some(p => p.id === id)) { id = `${prefix}-${slug}-${++n}`.slice(0, 32); }
    app.setup.pool.push({
      id, name: mn, icon: ICONS[app.setup.pool.length % ICONS.length], tags: [],
      family: mn, provider, apiModel: mn, baseUrl: baseUrl || undefined, keyEnv,
    });
    added++;
  }
  app.modelModal = null;
  render();
  toast(`已加入 ${added} 个模型，密钥 ${keyEnv} 只存一次`);
}

async function importReplayFile(file) {
  try {
    const text = await file.text();
    const m = JSON.parse(text);
    if (!m || !Array.isArray(m.events) || !Array.isArray(m.seats)) throw new Error('不是有效的回放文件（缺 events / seats）');
    app.meeting = m; app.imported = true; app.busy = false; app.replaySeq = lastSeq(m); app.filter = 'all'; app.boundsOpen = false;
    try { const r = await api('/api/render', { method: 'POST', body: { meeting: m } }); app.rendered = r.rendered || {}; } catch { app.rendered = {}; }
    const id = String(m.id || 'imported');
    if (location.hash === `#/m/${id}`) render(); else location.hash = `#/m/${id}`;
  } catch (e) { toast('导入失败：' + e.message); }
}

// ---------------- 会议页：顶部栏 ----------------

function statusPill(m) {
  if (m.phase === 'ready') return { cls: 'ready', txt: '待开始' };
  if (m.phase === 'running') return { cls: 'running', txt: '进行中' };
  if (!m.review) return { cls: 'reviewing', txt: '复盘中' };
  return { cls: 'ended', txt: '已终止' };
}

function topbarHTML(m) {
  const present = m.seats.filter(s => s.status === 'present').length;
  const pill = statusPill(m);
  return `<header class="topbar">
    <a class="brand" href="#/">圆桌</a>
    <div class="meet-title" title="${esc(m.brief.title)}">${esc(m.brief.title)}</div>
    <div class="stats">
      <span class="stat">第 <b>${m.round}</b> 轮</span>
      <span class="stat">在场 <b>${present}</b> 席</span>
      ${m.endless ? '<span class="status-pill endless">♾ 无尽模式</span>' : ''}
      <span class="status-pill ${pill.cls}">${pill.txt}</span>
      <span class="stat">已用 <b>${fmtTokens(m.usage.total)}</b> token</span>
      <span class="stat">时长 <b id="elapsed">${elapsedText(m)}</b></span>
    </div>
    <div class="top-actions">
      ${m.phase === 'running' && !app.imported ? '<button class="btn danger" data-action="stop">结束这局</button>' : ''}
      ${m.review ? `<a class="btn primary" href="#/m/${esc(m.id)}/review">看复盘</a>` : ''}
      <a class="btn ghost" href="/api/meetings/${esc(m.id)}/export" ${app.imported ? 'hidden' : ''} title="导出整局 JSON（事件流 + 复盘）——发给朋友，他点「导入回放文件」就能看">导出</a>
    </div>
  </header>`;
}

// ---------------- 会议页：圆桌主舞台 ----------------

function seatOf(m, id) { return m.seats.find(s => s.id === id); }

function computeStage(m, seq) {
  const evs = m.events.filter(e => e.seq <= seq);
  const joined = []; const left = {}; const speaks = {}; const invites = []; const kicks = []; const asks = {};
  let lastRound = 0;
  for (const e of evs) {
    if (e.round > lastRound) lastRound = e.round;
    if (e.type === 'seat_joined') joined.push(e.seatId);
    else if (e.type === 'seat_left') left[e.seatId] = e;
    else if (e.type === 'speak' && e.status === 'ok') speaks[e.actor] = e;
    else if (e.type === 'invite' && e.status === 'applied') invites.push(e);
    else if (e.type === 'kick' && e.status === 'applied') kicks.push(e);
    else if (e.type === 'ask_user' && e.status !== 'rejected' && e.status !== 'unprocessed') asks[e.actor] = e;
  }
  // 初始席位没有 seat_joined 事件，按 seats 里的 joinedRound 补上（否则种子席位在舞台上不显示）
  for (const s of m.seats) {
    if (s.joinedRound === 1 && !joined.includes(s.id)) joined.unshift(s.id);
  }
  return { evs, joined, left, speaks, invites, kicks, asks, lastRound };
}

function seatStatusLabel(seat, leftEv, speakEv, lastRound) {
  if (leftEv) return '已驱逐';
  if (speakEv && speakEv.round === lastRound && lastRound > 0) return '发言中';
  if (seat.joinedRound > 1 && seat.joinedRound >= lastRound - 1 && lastRound > 0) return '刚加入';
  return '旁听';
}

function stageSVG(m, seq) {
  const W = 900, H = 600, cx = W / 2, cy = H / 2 + 8;
  const st = computeStage(m, seq);
  const ids = st.joined;
  const n = ids.length;
  const parts = [];
  parts.push(`<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" class="stage-svg">`);
  if (!n) {
    parts.push(`<text x="${cx}" y="${cy}" text-anchor="middle" class="table-sub">还没有席位</text></svg>`);
    return parts.join('');
  }
  const pos = {};
  if (n === 1) pos[ids[0]] = { x: cx, y: cy - 6 };
  else {
    const rx = Math.min(330, 150 + n * 26), ry = Math.min(212, 100 + n * 18);
    ids.forEach((id, i) => { const a = (-90 + i * 360 / n) * Math.PI / 180; pos[id] = { x: cx + rx * Math.cos(a), y: cy + ry * Math.sin(a) }; });
  }
  const modelCount = {};
  ids.forEach(id => { const s = seatOf(m, id); if (s) modelCount[s.modelId] = (modelCount[s.modelId] || 0) + 1; });

  parts.push('<defs><linearGradient id="beam" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#f08fb0" stop-opacity="0.9"/><stop offset="1" stop-color="#f08fb0" stop-opacity="0.12"/></linearGradient></defs>');

  // 桌子
  if (n === 1) parts.push(`<circle cx="${cx}" cy="${cy - 6}" r="54" fill="#141821" stroke="#2a3040" stroke-width="1.5"/>`);
  else {
    const trx = Math.min(235, 88 + n * 18), try_ = Math.min(140, 56 + n * 12);
    parts.push(`<ellipse cx="${cx}" cy="${cy}" rx="${trx}" ry="${try_}" fill="#141821" stroke="#2a3040" stroke-width="1.5"/>`);
  }
  const ended = m.termination && seq >= lastSeq(m);
  const termLabel = ended ? '已终止' : (m.phase === 'running' ? '进行中' : '');
  parts.push(`<text x="${cx}" y="${cy - 4}" text-anchor="middle" class="table-title">${esc(trunc(m.brief.title, 12))}</text>`);
  parts.push(`<text x="${cx}" y="${cy + 14}" text-anchor="middle" class="table-sub">第 ${st.lastRound} 轮${termLabel ? ' · ' + termLabel : ''} · 在场 ${ids.filter(id => !st.left[id]).length} 席</text>`);

  // 连线：拉人 / 踢人
  for (const iv of st.invites) {
    const a = pos[iv.actor], b = pos[iv.seatId]; if (!a || !b) continue;
    const recent = iv.round >= st.lastRound - 1;
    parts.push(`<line x1="${a.x}" y1="${a.y}" x2="${b.x}" y2="${b.y}" stroke="#5ac8d9" stroke-width="${recent ? 1.6 : 1}" stroke-dasharray="6 5" opacity="${recent ? 0.9 : 0.2}"/>`);
    if (recent) parts.push(`<text x="${(a.x + b.x) / 2}" y="${(a.y + b.y) / 2 - 6}" text-anchor="middle" class="edge-label" fill="#5ac8d9">拉入</text>`);
  }
  for (const k of st.kicks) {
    const a = pos[k.actor], b = pos[k.target]; if (!a || !b) continue;
    const recent = k.round >= st.lastRound - 1;
    parts.push(`<line x1="${a.x}" y1="${a.y}" x2="${b.x}" y2="${b.y}" stroke="#e05d5d" stroke-width="1.6" opacity="${recent ? 0.9 : 0.22}"/>`);
    if (recent) parts.push(`<text x="${(a.x + b.x) / 2}" y="${(a.y + b.y) / 2 - 6}" text-anchor="middle" class="edge-label" fill="#e05d5d">踢出</text>`);
  }
  // 第四堵墙：向场外提问的光柱
  for (const [seatId, ask] of Object.entries(st.asks)) {
    if (ask.status !== 'pending' || !pos[seatId]) continue;
    const p = pos[seatId];
    parts.push(`<line x1="${p.x}" y1="${p.y}" x2="${W - 8}" y2="20" stroke="url(#beam)" stroke-width="3" stroke-linecap="round"/>`);
    parts.push(`<text x="${W - 12}" y="36" text-anchor="end" class="edge-label" fill="#f08fb0">向场外提问 ${esc(ask.id)}</text>`);
  }

  // 席位
  for (const id of ids) {
    const seat = seatOf(m, id); if (!seat) continue;
    const model = m.pool.find(p => p.id === seat.modelId) || { name: seat.modelId, icon: '●' };
    const p0 = pos[id]; const leftEv = st.left[id]; const isLeft = !!leftEv;
    const color = paletteColor(m, model.id || seat.modelId);
    const sameOrigin = modelCount[seat.modelId] >= 2;
    const ring = sameOrigin ? color : '#566072';
    const p = isLeft ? { x: p0.x + (p0.x - cx) * 0.2, y: p0.y + (p0.y - cy) * 0.2 } : p0;

    if (isLeft) {
      const tip = `空椅：第 ${leftEv.round} 轮被 ${leftEv.by} 踢出 — ${leftEv.kickReason || ''}`;
      parts.push(`<g><circle cx="${p0.x}" cy="${p0.y}" r="28" fill="none" stroke="#3a4152" stroke-width="1.5" stroke-dasharray="4 4"><title>${esc(tip)}</title></circle><text x="${p0.x}" y="${p0.y + 4}" text-anchor="middle" class="empty-chair">空椅</text></g>`);
    }
    const status = seatStatusLabel(seat, leftEv, st.speaks[id], st.lastRound);
    parts.push(`<g opacity="${isLeft ? 0.42 : 1}">`);
    parts.push(`<circle cx="${p.x}" cy="${p.y}" r="28" fill="${color}22" stroke="${ring}" stroke-width="${sameOrigin ? 2.6 : 1.6}"/>`);
    parts.push(`<text x="${p.x}" y="${p.y + 8}" text-anchor="middle" class="seat-icon">${esc(model.icon || '●')}</text>`);
    if (!isLeft) {
      const caps = [];
      if (seat.capabilities.net) caps.push('联');
      if (seat.capabilities.localTools) caps.push('具');
      if (seat.capabilities.shell) caps.push('壳');
      if (caps.length) parts.push(`<text x="${p.x}" y="${p.y - 36}" text-anchor="middle" class="cap-badge">${caps.join(' ')}</text>`);
    }
    parts.push(`<text x="${p.x}" y="${p.y + 46}" text-anchor="middle" class="seat-name">${esc(id)} · ${esc(model.name)}</text>`);
    parts.push(`<text x="${p.x}" y="${p.y + 60}" text-anchor="middle" class="seat-sub">${status}</text>`);
    if (sameOrigin && !isLeft) parts.push(`<text x="${p.x + 32}" y="${p.y - 20}" text-anchor="start" class="so-badge" fill="${color}">同源</text>`);
    parts.push('</g>');
  }

  parts.push('</svg>');
  return parts.join('');
}

function timelineHTML(m, seq) {
  const maxSeq = lastSeq(m);
  const ended = m.phase === 'ended';
  const rounds = m.events.filter(e => e.type === 'round_marker');
  const chips = rounds.map((r, i) => {
    const next = rounds[i + 1];
    const end = next ? next.seq - 1 : maxSeq;
    return `<button class="round-chip ${seq >= end ? 'past' : ''}" data-action="seek" data-seq="${end}" ${ended ? '' : 'disabled'}>R${r.round}</button>`;
  }).join('');
  const slider = ended
    ? `<input type="range" id="replay-slider" min="0" max="${maxSeq}" value="${seq}">`
    : '';
  return `<div class="timeline-bar"><span class="tl-label">${ended ? '回放' : '轮次'}</span>${chips || '<span class="tl-label">尚未开始</span>'}${slider}<span class="tl-pos">E${seq} / ${maxSeq}</span></div>`;
}

// ---------------- 会议页：留言板 ----------------

function briefCardText(m) {
  const c = m.config; const inf = v => (v === null ? '∞' : v);
  const stopT = c.stopProposalThreshold === 'half' ? '在场半数向上取整（ceil(在场/2)）' : `${c.stopProposalThreshold} 个其他在场席位`;
  return [
    `局标题：${m.brief.title}`,
    `局描述：${m.brief.description || '（未填写）'}`,
    `用户提出的问题：${m.brief.question || '（未填写）'}`,
    `必须交付：${m.brief.deliverable || '（未填写）'}`,
    `赌注/目标：${m.brief.stakes || '（未填写）'}`,
    '用户可不回：是',
    `本局硬边界计数：席位上限 ${c.maxSeats} / 模型数上限 ${c.maxModels} / 轮次上限 ${inf(c.maxRounds)} / 连续空轮 ${c.consecutiveEmptyThreshold} / token 上限 ${inf(c.tokenLimit)} / 时间上限 ${inf(c.timeLimitSec)} / 同源上限 ${c.sameOriginLimit} / 拉同源冷却 ${c.sameOriginCooldown} / 改规则附议门槛 ${c.ruleProposalThreshold} / 拉人附议门槛 ${c.inviteEndorsementThreshold} / 踢人附议门槛 ${c.kickEndorsementThreshold} / 停止提议附议门槛 ${stopT}`,
  ].join('\n');
}

function pinnedHTML(m) {
  const ended = m.phase === 'ended';
  const present = m.seats.filter(s => s.status === 'present');
  const roster = present.map(s => {
    const model = m.pool.find(p => p.id === s.modelId) || { name: s.modelId, icon: '●' };
    const capOn = s.capabilities.net || s.capabilities.localTools || s.capabilities.shell;
    const dis = ended || app.imported ? 'disabled' : '';
    return `<div class="roster-row">
      <span class="model-ico" style="border-color:${paletteColor(m, s.modelId)}">${esc(model.icon)}</span>
      <span class="seat-id">${esc(s.id)}</span><span>${esc(model.name)}</span>
      <span style="margin-left:auto">
        <button class="btn sm cap-btn ${capOn ? 'on' : ''}" data-action="cap-toggle" data-seat="${s.id}" ${dis} title="${capOn ? '点击关闭能力（立即生效）' : '点击开启联网 + 本地文件 + shell（5 秒确认）'}">${capOn ? '能力 · 开' : '能力 · 关'}</button>
      </span>
    </div>`;
  }).join('');
  const left = m.seats.filter(s => s.status === 'kicked');
  const leftHtml = left.length ? `<div class="muted" style="color:var(--muted);font-size:11.5px;margin-top:2px">已离开：${left.map(s => esc(s.id)).join('、')}</div>` : '';
  return `<div class="pinned"><div class="pin-card">
    <h4>在场</h4>
    ${roster || '<div class="muted" style="color:var(--muted);font-size:12px">暂无在场席位</div>'}
    ${leftHtml}
    ${present.length ? `<div class="cap-all-row"><button class="btn sm" data-action="cap-all" ${ended || app.imported ? 'disabled' : ''}>全部开启能力</button></div>` : ''}
  </div></div>`;
}

function filtersHTML() {
  return `<div class="filters">${FILTERS.map(f => `<button class="chip ${app.filter === f.k ? 'active' : ''}" data-action="filter" data-filter="${f.k}">${f.label}</button>`).join('')}</div>`;
}

function statusLabelFor(e) {
  if (e.status === 'ok') return null;
  if (e.status === 'pending') return e.type === 'ask_user' ? '待回复' : e.type === 'invite' ? '待附议' : '待处理';
  if (e.status === 'open') return e.type === 'propose_stop' ? '待附议' : '待议';
  return STATUS_LABELS[e.status] || e.status;
}
function statusClassFor(st) {
  if (['ok', 'applied', 'effective', 'recorded', 'injected', 'replied'].includes(st)) return 'st-good';
  if (['pending', 'open', 'queued'].includes(st)) return 'st-warn';
  if (st === 'rejected') return 'st-bad';
  return 'st-dim';
}

function seatColor(m, seatId) {
  const seat = m.seats.find(s => s.id === seatId);
  if (!seat) return null;
  const model = m.pool.find(p => p.id === seat.modelId);
  return { color: paletteColor(m, seat.modelId), name: model ? model.name : seat.modelId, icon: model ? (model.icon || '●') : '●' };
}

function cardHTML(e, m) {
  const r = app.rendered[e.id] || { text: String(e.text || e.type), summary: '', category: 'other' };
  if (e.type === 'round_marker') return `<div class="card-round">${esc(r.text.replace(/^—\s*|\s*—$/g, ''))}</div>`;
  const cat = r.category || 'other';
  const body = String(r.text || '').replace(/^\[E\d+\]\s*/, '');
  const stLabel = statusLabelFor(e);
  const who = seatColor(m, e.actor);
  const color = who ? who.color : (CAT_COLORS[cat] || CAT_COLORS.other);
  const whoHtml = who
    ? `<span class="who" style="color:${who.color}"><b>${esc(who.icon)} ${esc(who.name)}</b> · ${esc(e.actor)}</span>`
    : `<span class="eid">${esc(e.id)}</span>`;
  return `<article class="card" id="card-${esc(e.id)}" data-event="${esc(e.id)}" style="--cat:${color}">
    <div class="card-head">${whoHtml}<span class="tlabel">${esc(TYPE_LABELS[e.type] || e.type)}</span><span>第 ${e.round} 轮</span>${stLabel ? `<span class="status-chip ${statusClassFor(e.status)}">${esc(stLabel)}</span>` : ''}<span class="eid" style="margin-left:auto">${esc(e.id)}</span></div>
    <div class="card-body">${esc(body)}</div>
  </article>`;
}

function liveHTML(m) {
  const live = Array.isArray(m.live) ? m.live : [];
  if (!live.length) return '';
  return live.map(l => {
    const who = seatColor(m, l.seatId);
    const color = who ? who.color : CAT_COLORS.other;
    const head = who ? `<span class="who" style="color:${color}"><b>${esc(who.icon)} ${esc(who.name)}</b> · ${esc(l.seatId)}</span>` : '';
    if (l.pending) {
      const think = l.reasoning ? `<div class="live-think">${esc(l.reasoning)}</div>` : '';
      const body = l.streaming ? `<div class="card-body">${esc(l.streaming)}</div>` : '';
      return `<article class="card live" style="--cat:${color}">
        <div class="card-head">${head}<span class="tlabel">正在说…</span></div>
        ${think}${body}${!think && !body ? '<div class="card-body live-wait">正在想…</div>' : ''}
      </article>`;
    }
    const acts = Array.isArray(l.actions) ? l.actions : [];
    const txt = acts.length ? acts.map(a => {
      if (a && a.type === 'speak') return String(a.content ?? '');
      if (a && a.type === 'invite') return '拉人：' + (a.gap || '') + (a.suggested_model ? '（' + a.suggested_model + '）' : '');
      if (a && a.type === 'kick') return '踢人：' + (a.target || '') + ' ' + (a.reason || '');
      if (a && a.type === 'ask_user') return '问用户：' + (a.question || '');
      if (a && a.type === 'propose_stop') return '提议停止：' + (a.reason || '');
      if (a && a.type === 'endorse') return '附议：' + (a.target_event || '');
      return '[' + ((a && a.type) || '?') + ']';
    }).join('\n') : (l.text ? String(l.text).slice(0, 800) : '（这轮没说话）');
    return `<article class="card live" style="--cat:${color}">
      <div class="card-head">${head}<span class="tlabel">刚说完</span><span>本轮结算中…</span></div>
      <div class="card-body">${esc(txt)}</div>
    </article>`;
  }).join('');
}

function recentHTML(m, seq) {
  const all = m.events.filter(e => e.seq <= seq && e.type !== 'system_start');
  const recentStart = Math.max(0, all.length - 20);
  const older = all.slice(0, recentStart);
  const recent = all.slice(recentStart);
  const keyTypes = new Set(['chair_input', 'ask_user', 'ask_expired', 'invite', 'kick', 'seat_joined', 'seat_left', 'rule_proposal', 'rule_effective', 'propose_stop', 'endorse', 'capability_change', 'config_change', 'system_start', 'system_terminate', 'tool_call', 'tool_result']);
  const isKey = (e) => keyTypes.has(e.type) || ['rejected', 'effective', 'lapsed', 'unprocessed'].includes(e.status);
  const kept = older.filter(isKey);
  const folded = older.filter(e => !isKey(e) && e.type !== 'round_marker');
  const shown = [...kept, ...recent].filter(e => app.filter === 'all' || (app.rendered[e.id] && app.rendered[e.id].category) === app.filter);

  let html = '';
  if (app.filter === 'all' && folded.length) {
    html += `<details class="recap"><summary>前情提要（更早 ${folded.length} 条，已折叠；点开可展开原文）</summary>${folded.map(e => {
      const r = app.rendered[e.id] || { summary: e.type, text: '' };
      return `<div class="recap-line" data-action="toggle-recap"><span>${esc(r.summary || '')}</span><pre class="recap-full" hidden>${esc(String(r.text || '').replace(/^\[E\d+\]\s*/, ''))}</pre></div>`;
    }).join('')}</details>`;
  }
  if (!shown.length && !(m.live || []).length) html += `<div class="empty-hint">${all.length ? '这个筛选下暂时没有事件。' : '尚无席位发言。等待席位自行行动；系统不会催。'}</div>`;
  html += shown.map(e => cardHTML(e, m)).join('');
  html += liveHTML(m);
  return html;
}

function mailboxHTML(m, seq) {
  const evs = m.events.filter(e => e.seq <= seq);
  const active = m.phase === 'running' && !app.imported && !m.termination;
  const dis = active ? '' : 'disabled';
  const askable = evs.filter(e => e.type === 'ask_user' && e.status !== 'rejected' && e.status !== 'unprocessed' && (e.status === 'pending' || e.status === 'expired'));
  const inQueue = (m.chairQueue || []);

  const askHtml = askable.map(a => `<div class="mail-card">
      <div class="mail-head"><span class="eid">${esc(a.id)}</span><span>${esc(a.actor)} 问你</span></div>
      <div class="mail-q">${esc(a.question)}</div>
      <div class="mail-why">只有你能答：${esc(a.whyOnlyUser)}</div>
      <textarea id="reply-${esc(a.id)}" data-draft="reply-${esc(a.id)}" rows="2" placeholder="回它一句（下一轮全员都能看到）" ${dis}>${esc(draft('reply-' + a.id))}</textarea>
      <button class="btn primary sm" data-action="reply" data-ask="${esc(a.id)}" ${dis}>回复</button>
    </div>`).join('');

  const queueHtml = inQueue.length ? inQueue.map(q => `<div class="mail-card"><div class="mail-head"><span>待送达</span><span class="status-chip st-warn">下一轮</span></div><div class="mail-reply">${esc(q.text)}</div></div>`).join('') : '';

  return `<div class="mailbox">
    ${askHtml}
    ${queueHtml}
    <div class="composer">
      <textarea id="note-text" data-draft="note-text" rows="2" placeholder="跟他们说点啥…… 比如：别吵了，给个能直接照做的结论（下一轮全员可见）" ${dis}>${esc(draft('note-text'))}</textarea>
      <div class="row">
        <button class="btn sm" data-action="send-note" ${dis}>发出去</button>
        <span class="hint">下一轮他们都会看到</span>
      </div>
    </div>
  </div>`;
}

function boundsModalHTML(m) {
  const r = m.rules;
  const inf = v => (v === null || v === undefined ? '∞' : v);
  const rulesLine = `发言冷却 ${r.speakCooldown} 轮 | 拉人冷却 ${r.inviteCooldown} 轮 | 提问配额 ${r.questionQuota == null ? '不限' : r.questionQuota} | 拉人需附议 ${r.inviteNeedsEndorsement ? '是' : '否'} | 规则提案附议门槛 ${r.ruleEndorsementThreshold}`;
  return `<div class="modal-backdrop"><div class="modal">
    <h3>硬边界与已生效规则</h3>
    <div class="sub">硬边界由代码强制执行，运行中手动修改会记「硬边界变更」事件；席位的规则提案只能改白名单规则，改不了这里。</div>
    <div class="bounds-grid">${boundsFieldsHTML(m.config, 'md-cfg')}</div>
    <div class="section-title">当前状态</div>
    <div class="rules-line">连续空轮计数 ${m.emptyStreak} / ${m.config.consecutiveEmptyThreshold} | 已用 token ${m.usage.total} / ${inf(m.config.tokenLimit)} | 已用时长 ${fmtDur(elapsedText2(m))}</div>
    <div class="section-title">已生效讨论规则（可由席位规则提案按门槛演化）</div>
    <div class="rules-line">${esc(rulesLine)}</div>
    <div class="section-title">终止优先级</div>
    <div class="rules-line">手动停止 &gt; 预算耗尽（token / 时间） &gt; 轮次上限 &gt; 席位上限 / 停止提议达到门槛（结算中即时触发） &gt; 连续空轮阈值。同一轮按事件落板顺序处理，一旦终止，后续动作记「未处理」。</div>
    <div class="modal-actions">
      <button class="btn ghost" data-action="close-bounds">关闭</button>
      <button class="btn primary" data-action="save-bounds" ${m.phase === 'ended' || app.imported ? 'disabled' : ''}>保存修改</button>
    </div>
  </div></div>`;
}
function elapsedText2(m) { if (!m || !m.startedAtMs) return 0; return ((m.endedAtMs ?? Date.now()) - m.startedAtMs) / 1000; }

function capConfirmHTML() {
  const c = app.capConfirm; if (!c) return '';
  return `<div class="modal-backdrop" data-action="cancel-cap">
    <div class="modal">
      <h3>开启席位能力</h3>
      <div class="sub">${c.type === 'all' ? '将开启所有在场席位的「联网 + 本地文件 + shell」。' : `将开启 ${esc(c.seatId || '')} 的「联网 + 本地文件 + shell」。`}</div>
      <div class="cap-warn">⚠️ 这是真放权，没有沙箱：开启后它们能联网、读写这台电脑上的任意文件、直接执行命令。你无法预测它们会干什么，出了乱子后果自负。随时可以手动停止会议。</div>
      <div class="cap-count" id="cap-count">${c.countdown > 0 ? `请确认 ${c.countdown} 秒…` : '可以确认了'}</div>
      <div class="modal-actions">
        <button class="btn ghost" data-action="cancel-cap">取消</button>
        <button class="btn danger" id="cap-confirm-btn" data-action="confirm-cap" ${c.countdown > 0 ? 'disabled' : ''}>我已知晓，开启</button>
      </div>
    </div>
  </div>`;
}

function openCapConfirm(type, seatId) {
  closeCapConfirm();
  app.capConfirm = { type, seatId, countdown: 5 };
  render();
  app.capConfirm.timer = setInterval(() => {
    const c = app.capConfirm; if (!c) { clearInterval(app.capConfirm.timer); return; }
    c.countdown -= 1;
    const cntEl = document.getElementById('cap-count');
    const btnEl = document.getElementById('cap-confirm-btn');
    if (cntEl) cntEl.textContent = c.countdown > 0 ? `请确认 ${c.countdown} 秒…` : '可以确认了';
    if (btnEl) btnEl.disabled = c.countdown > 0;
    if (c.countdown <= 0) clearInterval(c.timer);
  }, 1000);
}

function closeCapConfirm() {
  if (app.capConfirm) {
    if (app.capConfirm.timer) clearInterval(app.capConfirm.timer);
    app.capConfirm = null;
  }
}

async function toggleCap(seatId) {
  const m = app.meeting; if (!m || app.imported) return;
  const seat = m.seats.find(s => s.id === seatId);
  if (!seat) return;
  const capOn = seat.capabilities.net || seat.capabilities.localTools || seat.capabilities.shell;
  if (capOn) {
    try {
      await api(`/api/meetings/${m.id}/capability`, { method: 'POST', body: { seatId, patch: { net: false, localTools: false, shell: false } } });
      await pollOnce(true); render(); toast(`${seatId} 能力已关闭`);
    } catch (e) { toast(e.message); }
  } else {
    openCapConfirm('single', seatId);
  }
}

async function confirmCap() {
  const c = app.capConfirm; if (!c || c.countdown > 0) return;
  const m = app.meeting; if (!m) return;
  const patch = { net: true, localTools: true, shell: true };
  try {
    if (c.type === 'all') {
      await api(`/api/meetings/${m.id}/capability/all`, { method: 'POST', body: patch });
    } else {
      await api(`/api/meetings/${m.id}/capability`, { method: 'POST', body: { seatId: c.seatId, patch } });
    }
    closeCapConfirm();
    await pollOnce(true); render();
    toast('能力已开启（联网 + 本地工具）');
  } catch (e) { closeCapConfirm(); render(); toast(e.message); }
}

function renderDesk(el) {
  const m = app.meeting;
  const seq = cutoffSeq();
  el.innerHTML = `
    ${topbarHTML(m)}
    <main class="layout">
      <section class="stage-pane">
        <div class="stage-wrap">${stageSVG(m, seq)}</div>
        ${timelineHTML(m, seq)}
      </section>
      <aside class="board-pane">
        ${pinnedHTML(m)}
        <div class="recent" id="recent-list">${recentHTML(m, seq)}</div>
        ${mailboxHTML(m, seq)}
      </aside>
    </main>
    ${app.boundsOpen ? boundsModalHTML(m) : ''}
    ${capConfirmHTML()}
    <div id="toast" class="toast ${app.toast ? 'show' : ''}">${esc(app.toast || '')}</div>`;
}

// ---------------- 复盘页 ----------------

function reviewTopbarHTML(m) {
  return `<header class="topbar">
    <a class="brand" href="#/">圆桌</a>
    <div class="meet-title" title="${esc(m.brief.title)}">${esc(m.brief.title)}</div>
    <div class="stats">
      <span class="status-pill ended">复盘</span>
      <span class="stat">${m.round} 轮</span>
      <span class="stat">${m.seats.length} 席</span>
      <span class="stat">${fmtTokens(m.usage.total)} token</span>
    </div>
    <div class="top-actions">
      <a class="btn primary" href="#/m/${esc(m.id)}">看回放</a>
      <button class="btn ghost" data-action="toggle-refs">${app.showRefs ? '收起留言板' : '看留言板'}</button>
      <a class="btn ghost" href="/api/meetings/${esc(m.id)}/export" ${app.imported ? 'hidden' : ''} title="导出整局 JSON（事件流 + 复盘）——发给朋友，他点「导入回放文件」就能看">导出</a>
    </div>
  </header>`;
}

function refsHTML(refs) {
  return (Array.isArray(refs) ? refs : []).map(x => `<button class="ref" data-action="goto-event" data-event="${esc(x)}">${esc(x)}</button>`).join('');
}

function refListHTML(items, emptyText = '无') {
  if (!items || !items.length) return `<div class="muted">${esc(emptyText)}</div>`;
  return `<ul>${items.map(it => `<li>${esc(it.text)} ${it.verified === false ? `<span class="tag-unverified">${esc(it.note || '未证实')}</span>` : ''} ${refsHTML(it.refs)}</li>`).join('')}</ul>`;
}

function reportHTML(m, r) {
  const genTxt = r.generatedBy === 'model' ? '复盘模型生成' : '确定性复盘（从留言板直接汇总）';
  const reviewedBy = (r.reviewedBy && r.reviewedBy.modelName) ? ` · ${esc(r.reviewedBy.modelName)}` : '';
  const sec = (title, body) => `<section><h3>${title}</h3>${body}</section>`;
  const v = r.verification;
  const warnNotes = (r.notes || []).filter(n => /失败|无法解析/.test(n));

  const topic = `<div class="kvline">${esc(r.topic.question || r.topic.title || '')}</div>`;
  const positions = r.positions.length ? `<ul>${r.positions.map(p => `<li><b>${esc(p.seat)}</b>${p.modelName ? `（${esc(p.modelName)}）` : ''}：${esc(p.text)} ${p.verified === false ? '<span class="tag-unverified">无有效回链</span>' : ''} ${refsHTML(p.refs)}</li>`).join('')}</ul>` : '<div class="muted">无</div>';
  const participants = `<div class="muted" style="font-size:12px">${r.participants.map(p => `${esc(p.seat)} ${esc(p.modelName)}${p.status === 'kicked' ? '（被踢）' : ''}${p.invitedBy ? `（${esc(p.invitedBy)} 拉入）` : ''}`).join(' · ')}</div>`;

  return `<h2>复盘</h2>
    <div class="meta">${genTxt}${reviewedBy} · ${esc(String(r.generatedAt || '').slice(0, 19).replace('T', ' '))}${v.refsChecked ? ` · 引用检查 ${v.refsChecked} 条，无效 ${v.invalidRefs.length} 条` : ''}</div>
    ${warnNotes.length ? `<section><h3>注意</h3><ul>${warnNotes.map(n => `<li>${esc(n)}</li>`).join('')}</ul></section>` : ''}
    ${sec('题目', topic)}
    ${sec('各方观点', positions)}
    ${sec('分歧', refListHTML(r.disagreements))}
    ${sec('共识', refListHTML(r.consensus))}
    ${sec('遗留风险', refListHTML(r.risks))}
    ${sec('谁在场', participants)}
    <div class="review-actions">
      <a class="btn primary" href="#/m/${esc(m.id)}">看回放</a>
      <a class="btn ghost" href="/api/meetings/${esc(m.id)}/export" ${app.imported ? 'hidden' : ''} title="导出整局 JSON（事件流 + 复盘）——发给朋友，他点「导入回放文件」就能看">导出</a>
      <a class="btn ghost" href="#/">新开一局</a>
    </div>`;
}

function reviewToolsHTML(m) {
  if (app.imported) return '';
  const cur = m.reviewModelId || '';
  const opts = [['', '跟随主位席位（默认）']].concat(m.pool.map(p => [p.id, `${p.icon} ${p.name}${p.provider === 'mock' ? '（演示）' : ''}`]));
  return `<div class="review-tools">
    <span class="rt-label">复盘由谁写</span>
    <select id="review-model">${opts.map(([v, l]) => `<option value="${esc(v)}" ${cur === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>
    <button class="btn sm" data-action="regen-review" ${app.reviewBusy ? 'disabled' : ''}>${app.reviewBusy ? '生成中…' : '重新生成复盘'}</button>
    <span class="rt-hint">${m.driverKind === 'mock' ? '演示模式只做确定性复盘，不调用模型。' : '复盘模型负责写观点 / 分歧 / 共识，引用会被代码逐条校验。'}</span>
  </div>`;
}

function renderReview(el) {
  const m = app.meeting;
  if (!m.review) { el.innerHTML = `<div class="loading">复盘生成中…</div>`; return; }
  const events = m.events.filter(e => e.type !== 'round_marker' && e.type !== 'system_start');
  const refsHtml = app.showRefs ? `<div class="board-refs" id="recent-list">
        ${events.map(e => cardHTML(e, m)).join('') || '<div class="empty-hint">还没有留言。</div>'}
      </div>` : '';
  el.innerHTML = `
    ${reviewTopbarHTML(m)}
    ${reviewToolsHTML(m)}
    <div class="review-layout ${app.showRefs ? '' : 'solo'}">
      <div class="report">${reportHTML(m, m.review)}</div>
      ${refsHtml}
    </div>`;
}

async function regenReview() {
  const m = app.meeting; if (!m || app.imported || app.reviewBusy) return;
  const sel = document.getElementById('review-model');
  const reviewModelId = sel ? sel.value : '';
  app.reviewBusy = true; render();
  try {
    const res = await api(`/api/meetings/${m.id}/review`, { method: 'POST', body: { regenerate: true, reviewModelId: reviewModelId || null } });
    app.meeting.review = res.review;
    app.meeting.reviewModelId = reviewModelId || null;
    app.reviewBusy = false;
    render();
    toast('复盘已重新生成');
  } catch (e) {
    app.reviewBusy = false;
    render();
    toast(e.message);
  }
}

// ---------------- 交互 ----------------

async function saveBounds() {
  const m = app.meeting; if (!m) return;
  const { out, errors } = collectBounds('md-cfg');
  if (errors.length) return toast(errors[0]);
  try {
    const res = await api(`/api/meetings/${m.id}/config`, { method: 'POST', body: { patch: out } });
    app.boundsOpen = false;
    await pollOnce(true);
    render();
    toast(res.changes && res.changes.length ? `硬边界已更新（${res.changes.length} 项），已记「硬边界变更」事件` : '没有变化');
  } catch (e) { toast(e.message); }
}

async function doStop() {
  if (!app.meeting || app.imported) return;
  if (!confirm('手动停止会议并进入复盘？')) return;
  try {
    await api(`/api/meetings/${app.meeting.id}/stop`, { method: 'POST' });
    await pollOnce(true);
    render();
    toast('已手动停止，进入复盘');
  } catch (e) { toast(e.message); }
}

async function doReply(askId) {
  const text = String(draft('reply-' + askId) || '').trim();
  if (!text) return toast('回复内容为空');
  try {
    await api(`/api/meetings/${app.meeting.id}/chair/reply`, { method: 'POST', body: { askEventId: askId, text } });
    delete app.drafts['reply-' + askId];
    await pollOnce(true);
    render();
    toast('回复已排队，下一轮全员可读');
  } catch (e) { toast(e.message); }
}

async function doSendNote() {
  const text = String(draft('note-text') || '').trim();
  if (!text) return toast('纸条内容为空');
  const toEl = document.getElementById('note-to');
  const to = toEl ? toEl.value : 'all';
  try {
    await api(`/api/meetings/${app.meeting.id}/chair/note`, { method: 'POST', body: { text, to } });
    delete app.drafts['note-text'];
    await pollOnce(true);
    render();
    toast('纸条已排队，下一轮全员可读');
  } catch (e) { toast(e.message); }
}

function gotoEvent(id) {
  const card = document.getElementById(`card-${id}`);
  if (card) { card.scrollIntoView({ block: 'center', behavior: 'smooth' }); flash(card); return; }
  if (app.route.view === 'desk' && app.meeting) {
    const e = app.meeting.events.find(x => x.id === id);
    if (e) {
      app.replaySeq = Math.max(cutoffSeq(), e.seq);
      render();
      setTimeout(() => { const c2 = document.getElementById(`card-${id}`); if (c2) { c2.scrollIntoView({ block: 'center' }); flash(c2); } }, 30);
      return;
    }
  }
  toast('留言板里没有这条事件');
}

document.addEventListener('click', async (ev) => {
  const el = ev.target.closest('[data-action]');
  if (!el) return;
  if (['INPUT', 'SELECT', 'TEXTAREA'].includes(el.tagName)) return;
  const action = el.dataset.action;
  try {
    if (action === 'toggle-bounds') { app.boundsOpen = !app.boundsOpen; render(); }
    else if (action === 'close-bounds') { app.boundsOpen = false; render(); }
    else if (action === 'save-bounds') { await saveBounds(); }
    else if (action === 'stop') { await doStop(); }
    else if (action === 'filter') { app.filter = el.dataset.filter; render(); }
    else if (action === 'goto-event') { gotoEvent(el.dataset.event); }
    else if (action === 'toggle-recap') { const pre = el.querySelector('.recap-full'); if (pre) pre.hidden = !pre.hidden; }
    else if (action === 'reply') { await doReply(el.dataset.ask); }
    else if (action === 'send-note') { await doSendNote(); }
    else if (action === 'seek') { if (app.meeting && app.meeting.phase === 'ended') { app.replaySeq = Number(el.dataset.seq); render(); } }
    else if (action === 'regen-review') { await regenReview(); }
    else if (action === 'cap-toggle') { await toggleCap(el.dataset.seat); }
    else if (action === 'cap-all') { openCapConfirm('all', null); }
    else if (action === 'cancel-cap') { if (ev.target === el) { closeCapConfirm(); render(); } }
    else if (action === 'confirm-cap') { await confirmCap(); }
    else if (action === 'toggle-refs') { app.showRefs = !app.showRefs; render(); }
    else if (action === 'new-meeting') { app.setup = initialSetup(); app.meeting = null; app.imported = false; if (app.route.view === 'setup') { app.route = { view: 'setup' }; render(); } else { location.hash = '#/'; } }
    else if (action === 'add-model') { openAddModel(); }
    else if (action === 'edit-model') { openEditModel(Number(el.dataset.idx)); }
    else if (action === 'remove-model') { removeModelFromPool(Number(el.dataset.idx)); }
    else if (action === 'set-seed') { syncSetupFromDOM(); const id = el.dataset.id; if (app.setup.pool.some(p => p.id === id)) { app.setup.seedModelId = id; render(); } }
    else if (action === 'pick-preset') {
      const id = el.dataset.id;
      const all = [...((app.defaults && app.defaults.pool) || []), ...((app.defaults && app.defaults.livePreset) || [])];
      const p = all.find(x => x.id === id);
      if (!p) return;
      if (!app.setup.pool.some(x => x.id === id)) app.setup.pool.push({ ...p, tags: [...(p.tags || [])] });
      if (!app.setup.seedModelId) app.setup.seedModelId = id;
      app.modelModal = null;
      render();
    }
    else if (action === 'save-model') { await saveModel(); }
    else if (action === 'confirm-remove-model') { if (app.modelModal && app.modelModal.mode === 'edit') removeModelFromPool(app.modelModal.idx); }
    else if (action === 'close-model') { if (ev.target === el) { app.modelModal = null; render(); } }
    else if (action === 'save-key') { await saveKey(el.dataset.name); }
    else if (action === 'clear-key') { await clearKey(el.dataset.name); }
    else if (action === 'fetch-models') { await fetchGatewayModels(); }
    else if (action === 'pick-gw-model') { if (app.modelModal) { app.modelModal.draft.apiModel = el.dataset.id; if (!app.modelModal.draft.name) app.modelModal.draft.name = el.dataset.id; render(); } }
    else if (action === 'test-key') { await testModelKey(); }
    else if (action === 'add-seat') { app.seatSlot = true; render(); }
    else if (action === 'close-seat') { if (ev.target === el) { app.seatSlot = null; render(); } }
    else if (action === 'pick-seat') { const id = el.dataset.id; const st = app.setup; if (st && id && !st.initialSeats.includes(id)) st.initialSeats.push(id); app.seatSlot = null; render(); }
    else if (action === 'remove-seat') { const idx = Number(el.dataset.slot); if (app.setup && app.setup.initialSeats) app.setup.initialSeats.splice(idx - 1, 1); render(); }
    else if (action === 'bulk-add-gateway') { bulkAddGateway(); }
    else if (action === 'start') { await startFromSetup(); }
    else if (action === 'delete-meeting') {
      const id = el.dataset.id;
      if (!confirm('删除这局会议及其回放文件？不可恢复。')) return;
      await api(`/api/meetings/${encodeURIComponent(id)}`, { method: 'DELETE' });
      await navigate();
    }
  } catch (e) { toast(e.message); }
});

document.addEventListener('change', async (ev) => {
  const t = ev.target;
  if (!t || !t.dataset) return;
  if (t.dataset.action === 'cap') {
    const seatId = t.dataset.seat, cap = t.dataset.cap, on = t.checked;
    try {
      await api(`/api/meetings/${app.meeting.id}/capability`, { method: 'POST', body: { seatId, patch: { [cap]: on } } });
      await pollOnce(true);
      render();
      toast(`${seatId} ${{ net: '联网', localTools: '本地工具', shell: 'shell' }[cap]}=${on ? '开' : '关'}`);
    } catch (e) {
      t.checked = !on;
      toast(e.message);
    }
  } else if (t.id === 'budget-seats') {
    const n = Number(t.value);
    if (Number.isInteger(n) && n >= 2 && n <= 16 && app.setup) { app.setup.config.maxSeats = n; render(); }
  } else if (t.id === 'budget-endless') {
    if (app.setup) { app.setup.endless = t.checked; render(); }
  } else if (t.dataset.infFor) {
    const target = document.getElementById(t.dataset.infFor);
    if (target) target.disabled = t.checked;
  } else if (t.dataset.mm && app.modelModal) {
    app.modelModal.draft[t.dataset.mm] = t.value;
    if (t.dataset.mm === 'provider') render();
  } else if (t.dataset.gw && app.modelModal) {
    app.modelModal.bulk[t.dataset.gw] = t.value;
  } else if (t.id === 'import-file' && t.files && t.files[0]) {
    await importReplayFile(t.files[0]);
  }
});

function updateReplayView() {
  const m = app.meeting; if (!m) return;
  const seq = cutoffSeq();
  const wrap = document.querySelector('.stage-wrap'); if (wrap) wrap.innerHTML = stageSVG(m, seq);
  const rl = document.getElementById('recent-list'); if (rl) rl.innerHTML = recentHTML(m, seq);
  const pos = document.querySelector('.tl-pos'); if (pos) pos.textContent = `E${seq} / ${lastSeq(m)}`;
  $$('.round-chip').forEach(c => c.classList.toggle('past', seq >= Number(c.dataset.seq)));
}

// 记一下「自己填一个」是否展开：render() 重建 innerHTML 后别把它合上
document.addEventListener('toggle', (ev) => {
  const t = ev.target;
  if (t && t.classList && t.classList.contains('adv-form') && app.modelModal) app.modelModal.advOpen = t.open;
}, true);

document.addEventListener('input', (ev) => {
  const t = ev.target;
  if (!t || !t.dataset) return;
  if (t.dataset.draft) app.drafts[t.dataset.draft] = t.value;
  if (t.dataset.mm && app.modelModal) {
    const k = t.dataset.mm;
    if (k === 'tags') app.modelModal.draft.tags = t.value.split(/[,，]/).map(x => x.trim()).filter(Boolean);
    else app.modelModal.draft[k] = t.value;
  }
  if (t.dataset.gw && app.modelModal) app.modelModal.bulk[t.dataset.gw] = t.value;
  if (t.id === 'replay-slider') { app.replaySeq = Number(t.value); updateReplayView(); }
});

// ---------------- 启动 ----------------

async function boot() {
  try {
    app.defaults = await api('/api/defaults');
  } catch (e) {
    document.getElementById('app').innerHTML = `<div class="empty-state">无法连接本地服务：${esc(e.message)}</div>`;
    return;
  }
  window.addEventListener('hashchange', navigate);
  await navigate();
  setInterval(() => {
    const el = document.getElementById('elapsed');
    if (el && app.meeting) el.textContent = elapsedText(app.meeting);
  }, 1000);
}
boot();
