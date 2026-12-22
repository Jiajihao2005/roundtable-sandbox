// 本地服务：静态前端 + JSON API + 会议推进循环（SSE 不做，前端轮询）
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { MeetingState, ModelDef } from '../core/types.ts';
import { changeConfig, createMeeting, manualStop, queueChairNote, queueChairReply, setCapability, startMeeting } from '../core/engine.ts';
import { runRound } from '../core/runner.ts';
import { runReview } from '../core/review.ts';
import { AnthropicDriver, OpenAiCompatDriver, createDriver } from '../adapters/adapters.ts';
import { MockDriver } from '../core/mock-driver.ts';
import { createToolRunner } from '../tools/sandbox.ts';
import { CONFIG_FIELDS, DEFAULT_CONFIG, DEFAULT_POOL, LIVE_PRESET, RULE_SPECS, TERMINATION_LABELS } from '../core/defaults.ts';
import { DATA_DIR, deleteMeeting, listMeetings, loadMeeting, saveMeeting, validMeetingId } from './store.ts';
import { eventCategory, formatEvent, summarizeEvent } from '../core/format.ts';
import { RULE_ANNOUNCEMENT } from '../core/prompts.ts';
import { bootstrapEnv, clearKey, keyStatus, knownKeyNames, setKey, validKeyName } from './secrets.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../../public');

// 读取 .env 与前端保存的密钥到 process.env（必须在读 PORT/HOST 之前）
bootstrapEnv(path.resolve(__dirname, '../../.env'));

const PORT = Number(process.env.PORT || 4321);
const HOST = process.env.HOST || '127.0.0.1';

const meetings = new Map<string, MeetingState>();
const busy = new Set<string>();
const tools = createToolRunner(DATA_DIR);
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

function getMeeting(id: string): MeetingState | null {
  if (meetings.has(id)) return meetings.get(id)!;
  const s = loadMeeting(id);
  if (s) meetings.set(id, s);
  return s;
}

function persist(state: MeetingState): void {
  try {
    saveMeeting(state);
  } catch (e) {
    console.error('[save]', e);
  }
}

function renderMap(state: MeetingState): Record<string, { text: string; summary: string; category: string }> {
  const out: Record<string, { text: string; summary: string; category: string }> = {};
  for (const e of state.events) {
    out[e.id] = { text: formatEvent(e, state), summary: summarizeEvent(e, state), category: eventCategory(e) };
  }
  return out;
}

function driverFor(state: MeetingState) {
  return state.driverKind === 'mock' ? new MockDriver() : createDriver(state);
}

async function finalize(state: MeetingState): Promise<void> {
  if (!state.termination || state.review) return;
  const d = state.driverKind === 'mock' ? null : createDriver(state);
  await runReview(state, d);
  persist(state);
}

async function runLoop(id: string): Promise<void> {
  const state = getMeeting(id);
  if (!state || busy.has(id)) return;
  busy.add(id);
  try {
    const driver = driverFor(state);
    while (state.phase === 'running' && !state.termination) {
      await runRound(state, driver, tools);
      persist(state);
      if (state.termination) break;
      const pace = state.paceMs ?? (state.driverKind === 'mock' ? 900 : 150);
      await sleep(pace);
    }
    await finalize(state);
  } catch (e) {
    console.error('[loop]', e);
  } finally {
    busy.delete(id);
  }
}

function sendJson(res: http.ServerResponse, status: number, obj: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function readBody(req: http.IncomingMessage): Promise<Record<string, any>> {
  return new Promise(resolve => {
    let data = '';
    req.on('data', c => {
      data += c;
      if (data.length > 2_000_000) req.destroy();
    });
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function serveStatic(res: http.ServerResponse, rel: string): void {
  const file = path.resolve(PUBLIC_DIR, '.' + rel);
  if (file !== PUBLIC_DIR && !file.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403);
    res.end();
    return;
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('not found');
      return;
    }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url ?? '/', 'http://localhost');
    const p = u.pathname;

    if (req.method === 'GET' && !p.startsWith('/api/')) {
      return serveStatic(res, p === '/' ? '/index.html' : p);
    }
    if (p === '/api/health') return sendJson(res, 200, { ok: true });
    if (p === '/api/defaults' && req.method === 'GET') {
      return sendJson(res, 200, { config: DEFAULT_CONFIG, pool: DEFAULT_POOL, livePreset: LIVE_PRESET, ruleSpecs: RULE_SPECS, configFields: CONFIG_FIELDS, terminationLabels: TERMINATION_LABELS, ruleAnnouncement: RULE_ANNOUNCEMENT });
    }
    if (p === '/api/keys' && req.method === 'GET') {
      const extra = (u.searchParams.get('names') || '').split(',').map(x => x.trim().toUpperCase()).filter(Boolean).slice(0, 60);
      const names = [...new Set([...knownKeyNames(), ...extra])].filter(validKeyName);
      return sendJson(res, 200, { keys: names.map(keyStatus) });
    }
    if (p === '/api/keys' && req.method === 'POST') {
      const b = await readBody(req);
      const name = String(b.name ?? '').trim().toUpperCase();
      const value = typeof b.value === 'string' ? b.value : '';
      const r = value.trim() ? setKey(name, value) : clearKey(name);
      if (!r.ok) return sendJson(res, 400, { error: r.error });
      return sendJson(res, 200, { ok: true, status: keyStatus(name) });
    }
    if (p === '/api/keys/test' && req.method === 'POST') {
      const b = await readBody(req);
      const provider = b.provider === 'anthropic' ? 'anthropic' : b.provider === 'openai-compatible' ? 'openai-compatible' : null;
      if (!provider) return sendJson(res, 200, { ok: true, mock: true, ms: 0, text: 'Mock 模型不需要联网测试' });
      const apiModel = String(b.apiModel ?? '').trim();
      if (!apiModel) return sendJson(res, 200, { ok: false, error: '还没填 apiModel' });
      const model: ModelDef = {
        id: String(b.id ?? 'test'), name: String(b.name ?? 'test'), icon: '●', tags: [], family: String(b.family ?? ''),
        provider, apiModel,
        baseUrl: String(b.baseUrl ?? '').trim() || undefined,
        keyEnv: String(b.keyEnv ?? '').trim().toUpperCase() || undefined,
      };
      const drv = provider === 'anthropic' ? new AnthropicDriver() : new OpenAiCompatDriver();
      const t0 = Date.now();
      try {
        const r = await drv.complete({ state: null as unknown as MeetingState, seat: null, model, round: 0, prompt: '连通性测试：只回复 JSON {"ok":true}' });
        const ms = Date.now() - t0;
        if (r.error) return sendJson(res, 200, { ok: false, error: r.error, ms });
        return sendJson(res, 200, { ok: true, ms, text: String(r.text ?? '').slice(0, 160) });
      } catch (e) {
        return sendJson(res, 200, { ok: false, error: e instanceof Error ? e.message : String(e), ms: Date.now() - t0 });
      }
    }
    if (p === '/api/gateway/models' && req.method === 'POST') {
      // 聚合网关：一个 baseUrl + 一个 key → 拉出它下面的一堆模型（GET {baseUrl}/models）
      const b = await readBody(req);
      const baseUrl = String(b.baseUrl ?? '').trim().replace(/\/+$/, '');
      const keyEnv = String(b.keyEnv ?? '').trim().toUpperCase();
      const provider = b.provider === 'anthropic' ? 'anthropic' : 'openai-compatible';
      if (!baseUrl) return sendJson(res, 200, { ok: false, error: '先填接口地址' });
      const key = keyEnv ? (process.env[keyEnv] ?? '') : '';
      if (keyEnv && !key) return sendJson(res, 200, { ok: false, error: `缺少环境变量 ${keyEnv}` });
      try {
        const url = provider === 'anthropic' ? `${baseUrl}/v1/models` : `${baseUrl}/models`;
        const headers: Record<string, string> = provider === 'anthropic'
          ? { 'x-api-key': key, 'anthropic-version': '2023-06-01' }
          : { authorization: `Bearer ${key}` };
        const r = await fetch(url, { headers, signal: AbortSignal.timeout(20000) });
        if (!r.ok) return sendJson(res, 200, { ok: false, error: `HTTP ${r.status}` });
        const data = (await r.json()) as any;
        const arr: any[] = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : [];
        const models = arr.map((m: any) => (typeof m === 'string' ? m : (m?.id ?? m?.name))).filter(Boolean).map(String);
        return sendJson(res, 200, { ok: true, models });
      } catch (e) {
        return sendJson(res, 200, { ok: false, error: e instanceof Error ? e.message : String(e), ms: 0 });
      }
    }
    if (p === '/api/render' && req.method === 'POST') {
      const body = await readBody(req);
      const m = body.meeting;
      if (!m || !Array.isArray(m.events)) return sendJson(res, 400, { error: '缺少 meeting.events' });
      try {
        return sendJson(res, 200, { rendered: renderMap(m as MeetingState) });
      } catch (e) {
        return sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
      }
    }
    if (p === '/api/meetings' && req.method === 'GET') return sendJson(res, 200, { meetings: listMeetings() });
    if (p === '/api/meetings' && req.method === 'POST') {
      const body = await readBody(req);
      let state: MeetingState;
      try {
        state = createMeeting({
          brief: body.brief ?? {},
          config: body.config ?? {},
          pool: body.pool,
          seedModelId: String(body.seedModelId ?? ''),
          driverKind: body.driverKind === 'live' ? 'live' : 'mock',
          reviewModelId: typeof body.reviewModelId === 'string' && body.reviewModelId ? body.reviewModelId : null,
          endless: body.endless === true,
          initialSeats: Array.isArray(body.initialSeats) ? body.initialSeats : undefined,
          paceMs: typeof body.paceMs === 'number' && body.paceMs >= 0 ? body.paceMs : undefined,
        });
      } catch (e) {
        return sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
      }
      meetings.set(state.id, state);
      saveMeeting(state);
      if (body.start !== false) {
        startMeeting(state);
        persist(state);
        void runLoop(state.id);
      }
      return sendJson(res, 201, { meeting: state, rendered: renderMap(state) });
    }

    const m = /^\/api\/meetings\/([^/]+)(?:\/(.*))?$/.exec(p);
    if (m) {
      const id = decodeURIComponent(m[1]);
      const rest = m[2] ?? '';
      if (!validMeetingId(id)) return sendJson(res, 400, { error: '非法会议 id' });
      if (req.method === 'DELETE' && rest === '') {
        meetings.delete(id);
        deleteMeeting(id);
        return sendJson(res, 200, { ok: true });
      }
      const state = getMeeting(id);
      if (!state) return sendJson(res, 404, { error: '会议不存在' });

      if (req.method === 'GET' && rest === '') return sendJson(res, 200, { meeting: state, busy: busy.has(id), rendered: renderMap(state) });
      if (req.method === 'GET' && rest === 'export') {
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'content-disposition': `attachment; filename="roundtable-${id}.json"`,
        });
        return res.end(JSON.stringify(state, null, 2));
      }
      if (req.method === 'POST' && rest === 'start') {
        if (state.phase !== 'running') return sendJson(res, 409, { error: '该会议不在可开始状态' });
        if (!busy.has(id)) void runLoop(id);
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === 'POST' && rest === 'stop') {
        const r = manualStop(state);
        persist(state);
        if (state.termination && !state.review && !busy.has(id)) void finalize(state);
        return sendJson(res, r.ok ? 200 : 409, r);
      }
      if (req.method === 'POST' && rest === 'chair/reply') {
        const b = await readBody(req);
        const r = queueChairReply(state, String(b.askEventId ?? ''), String(b.text ?? ''));
        if (r.ok) persist(state);
        return sendJson(res, r.ok ? 200 : 409, r);
      }
      if (req.method === 'POST' && rest === 'chair/note') {
        const b = await readBody(req);
        const r = queueChairNote(state, String(b.text ?? ''), String(b.to ?? 'all'));
        if (r.ok) persist(state);
        return sendJson(res, r.ok ? 200 : 409, r);
      }
      if (req.method === 'POST' && rest === 'config') {
        const b = await readBody(req);
        const r = changeConfig(state, (b.patch && typeof b.patch === 'object') ? b.patch : {});
        if (r.ok) persist(state);
        return sendJson(res, r.ok ? 200 : 409, r);
      }
      if (req.method === 'POST' && rest === 'capability/all') {
        const b = await readBody(req);
        const patch = { net: b.net === true, localTools: b.localTools === true, shell: b.shell === true };
        const seats = state.seats.filter(s => s.status === 'present');
        const results = seats.map(seat => setCapability(state, seat.id, patch));
        if (results.some(r => r.ok)) persist(state);
        return sendJson(res, 200, { ok: true, applied: results.filter(r => r.ok).length });
      }
      if (req.method === 'POST' && rest === 'capability') {
        const b = await readBody(req);
        const r = setCapability(state, String(b.seatId ?? ''), (b.patch && typeof b.patch === 'object') ? b.patch : {});
        if (r.ok) persist(state);
        return sendJson(res, r.ok ? 200 : 409, r);
      }
      if (req.method === 'POST' && rest === 'review') {
        const b = await readBody(req);
        if (!state.termination) return sendJson(res, 409, { error: '会议尚未终止' });
        if (busy.has(id)) return sendJson(res, 409, { error: '会议还在推进或收尾，稍等再生成复盘' });
        if ('reviewModelId' in b) {
          const rid = typeof b.reviewModelId === 'string' && b.reviewModelId ? b.reviewModelId : null;
          if (rid && !state.pool.some(m => m.id === rid)) return sendJson(res, 400, { error: `复盘模型不在模型池内：${rid}` });
          state.reviewModelId = rid;
          persist(state);
        }
        if (!state.review || b.regenerate === true) {
          state.review = null;
          state.reviewUsage = null;
          const d = state.driverKind === 'mock' ? null : createDriver(state);
          await runReview(state, d);
          persist(state);
        }
        return sendJson(res, 200, { ok: true, review: state.review });
      }
    }
    return sendJson(res, 404, { error: 'not found' });
  } catch (e) {
    console.error(e);
    if (!res.headersSent) sendJson(res, 500, { error: e instanceof Error ? e.message : String(e) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`圆桌 已启动： http://${HOST}:${PORT}`);
});
