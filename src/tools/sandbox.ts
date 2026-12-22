// 本地工具 & 联网：默认全关；主席按席位手动打开后就是「真放权」——
// 不限制目录、不限制命令：能读写这台机器上任意可读写路径，能在用户主目录下执行命令。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { exec } from 'node:child_process';
import type { ToolRunner } from '../core/types.ts';

/** 路径解析：支持 ~ 和相对路径（相对路径以用户主目录为基准）；不做越界限制 */
function expandPath(input: unknown): string {
  let p = typeof input === 'string' ? input.trim() : '';
  if (!p) p = '.';
  if (p === '~') p = os.homedir();
  else if (p.startsWith('~/')) p = path.join(os.homedir(), p.slice(2));
  if (!path.isAbsolute(p)) p = path.resolve(os.homedir(), p);
  return p;
}

function stripHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

export function createToolRunner(_dataDir: string): ToolRunner {
  return async ({ tool, args }) => {
    if (tool === 'fs_list') {
      const dir = expandPath(args.path);
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      return entries.map(e => `${e.isDirectory() ? 'd' : 'f'} ${e.name}`).join('\n') || '（空目录）';
    }
    if (tool === 'fs_read') {
      const file = expandPath(args.path);
      return fs.readFileSync(file, 'utf8').slice(0, 4000);
    }
    if (tool === 'fs_write') {
      const file = expandPath(args.path);
      const content = String(args.content ?? '');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content.slice(0, 8000), 'utf8');
      return `已写入 ${file}（${content.length} 字符，超出 8000 部分已截断）`;
    }
    if (tool === 'web_fetch') {
      const url = String(args.url ?? '').trim();
      let u: URL;
      try {
        u = new URL(url);
      } catch {
        throw new Error('无效 URL');
      }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('只允许 http/https');
      const res = await fetch(u, { signal: AbortSignal.timeout(8000), headers: { 'user-agent': 'roundtable/0.1' } });
      const body = await res.text();
      return `HTTP ${res.status} ${u.href}\n${stripHtml(body).slice(0, 3000)}`;
    }
    if (tool === 'shell') {
      const command = String(args.command ?? '').trim();
      if (!command) throw new Error('缺 command');
      return await new Promise<string>(resolve => {
        exec(
          command,
          { cwd: os.homedir(), timeout: 30000, maxBuffer: 1024 * 1024, env: process.env },
          (err, stdout, stderr) => {
            const code = err && typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : (err ? 1 : 0);
            const out = `${stdout ?? ''}${stderr ? `\n[stderr] ${stderr}` : ''}${err && !stdout && !stderr ? `\n[error] ${err.message}` : ''}`.trim();
            resolve(((out ? out + '\n' : '') + `[exit ${code}]`).slice(0, 4000) || '（无输出）');
          },
        );
      });
    }
    throw new Error(`未知工具：${tool}`);
  };
}
