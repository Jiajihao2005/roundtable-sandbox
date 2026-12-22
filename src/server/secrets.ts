// 服务密钥：key 只进 process.env，不进会议存档、不回显给前端。
// 两个来源：项目根目录 .env（手写，gitignore）和 data/secrets.json（前端「密钥」卡片保存，权限 0600，gitignore）。
// 优先级：真实环境变量 > 前端保存（data/secrets.json）> .env。
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, ensureDirs } from './store.ts';
import { LIVE_PRESET } from '../core/defaults.ts';

const NAME_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const FILE_LIMIT = 256 * 1024;

let inherited = new Set<string>();
let uiNames = new Set<string>();
let dotEnvValues: Record<string, string> = {};

export function validKeyName(name: string): boolean {
  return NAME_RE.test(name);
}

function secretsFile(): string {
  return path.join(DATA_DIR, 'secrets.json');
}

function readSecrets(): Record<string, string> {
  try {
    const st = fs.statSync(secretsFile());
    if (!st.isFile() || st.size > FILE_LIMIT) return {};
    const raw = JSON.parse(fs.readFileSync(secretsFile(), 'utf8'));
    const out: Record<string, string> = {};
    if (raw && typeof raw === 'object') {
      for (const [k, v] of Object.entries(raw)) {
        if (validKeyName(k) && typeof v === 'string' && v.trim()) out[k] = v.trim();
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writeSecrets(obj: Record<string, string>): void {
  ensureDirs();
  const file = secretsFile();
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {
    // 某些文件系统不支持 chmod
  }
  fs.renameSync(tmp, file);
}

function parseDotEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (v) out[m[1]] = v;
  }
  return out;
}

/** 启动时调用（必须在读取 PORT/HOST 之前）：加载 .env 与前端保存的密钥到 process.env */
export function bootstrapEnv(dotEnvPath: string): void {
  inherited = new Set(Object.keys(process.env));
  dotEnvValues = {};
  try {
    if (fs.existsSync(dotEnvPath)) dotEnvValues = parseDotEnv(fs.readFileSync(dotEnvPath, 'utf8'));
  } catch {
    dotEnvValues = {};
  }
  for (const [k, v] of Object.entries(dotEnvValues)) {
    if (process.env[k] === undefined) process.env[k] = v;
  }
  const file = readSecrets();
  uiNames = new Set();
  for (const [k, v] of Object.entries(file)) {
    if (inherited.has(k)) continue; // 真实环境变量优先
    uiNames.add(k);
    process.env[k] = v; // 前端保存的覆盖 .env
  }
}

export interface KeyStatus {
  name: string;
  set: boolean;
  source: 'ui' | 'env' | null;
}

export function keyStatus(name: string): KeyStatus {
  if (!validKeyName(name)) return { name, set: false, source: null };
  if (uiNames.has(name) && process.env[name]) return { name, set: true, source: 'ui' };
  if (process.env[name]) return { name, set: true, source: 'env' };
  return { name, set: false, source: null };
}

/** 前端可能关心的变量名：预设里的 + 通用默认 + 已保存的 */
export function knownKeyNames(): string[] {
  const names = new Set<string>(['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', ...uiNames]);
  for (const p of LIVE_PRESET) if (p.keyEnv) names.add(p.keyEnv);
  return [...names].filter(validKeyName).sort();
}

export function setKey(name: string, value: string): { ok: boolean; error?: string } {
  const n = String(name ?? '').trim();
  if (!validKeyName(n)) return { ok: false, error: '密钥名只能是大写字母、数字、下划线，且以字母开头（如 DEEPSEEK_API_KEY）' };
  const v = String(value ?? '').trim();
  if (!v) return clearKey(n);
  if (v.length > 4096) return { ok: false, error: 'key 太长了' };
  if (/[\r\n]/.test(v)) return { ok: false, error: 'key 不能包含换行' };
  const file = readSecrets();
  file[n] = v;
  try {
    writeSecrets(file);
  } catch (e) {
    return { ok: false, error: `保存失败：${e instanceof Error ? e.message : String(e)}` };
  }
  uiNames.add(n);
  process.env[n] = v; // 立即生效，不用重启
  return { ok: true };
}

export function clearKey(name: string): { ok: boolean; error?: string } {
  const n = String(name ?? '').trim();
  if (!validKeyName(n)) return { ok: false, error: '非法密钥名' };
  const file = readSecrets();
  const had = n in file;
  if (had) {
    delete file[n];
    try {
      writeSecrets(file);
    } catch (e) {
      return { ok: false, error: `清除失败：${e instanceof Error ? e.message : String(e)}` };
    }
  }
  const wasUi = uiNames.delete(n);
  if (wasUi || had) {
    if (dotEnvValues[n] && !inherited.has(n)) process.env[n] = dotEnvValues[n];
    else if (!inherited.has(n)) delete process.env[n];
  }
  return { ok: true };
}
