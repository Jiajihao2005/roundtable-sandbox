// 存档：每局一份完整 JSON（事件流 + 配置 + 复盘），就是回放文件。
import fs from 'node:fs';
import path from 'node:path';
import type { MeetingState } from '../core/types.ts';

export const DATA_DIR = process.env.ARENA_DATA_DIR || path.resolve(process.cwd(), 'data');
export const MEETINGS_DIR = path.join(DATA_DIR, 'meetings');

export function ensureDirs(): void {
  fs.mkdirSync(MEETINGS_DIR, { recursive: true });
  fs.mkdirSync(path.join(DATA_DIR, 'sandboxes'), { recursive: true });
}

export function validMeetingId(id: string): boolean {
  return /^[A-Za-z0-9_-]{1,64}$/.test(id);
}

export function saveMeeting(state: MeetingState): void {
  ensureDirs();
  const file = path.join(MEETINGS_DIR, `${state.id}.json`);
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

export function loadMeeting(id: string): MeetingState | null {
  if (!validMeetingId(id)) return null;
  try {
    const raw = fs.readFileSync(path.join(MEETINGS_DIR, `${id}.json`), 'utf8');
    return JSON.parse(raw) as MeetingState;
  } catch {
    return null;
  }
}

export function deleteMeeting(id: string): boolean {
  if (!validMeetingId(id)) return false;
  try {
    fs.unlinkSync(path.join(MEETINGS_DIR, `${id}.json`));
    return true;
  } catch {
    return false;
  }
}

export function listMeetings(): { id: string; title: string; createdAt: string; phase: string; round: number; seats: number; hasReview: boolean; termination: string | null }[] {
  ensureDirs();
  const out: { id: string; title: string; createdAt: string; phase: string; round: number; seats: number; hasReview: boolean; termination: string | null }[] = [];
  for (const f of fs.readdirSync(MEETINGS_DIR)) {
    if (!f.endsWith('.json')) continue;
    try {
      const s = JSON.parse(fs.readFileSync(path.join(MEETINGS_DIR, f), 'utf8')) as MeetingState;
      out.push({
        id: s.id,
        title: s.brief?.title ?? '未命名局',
        createdAt: s.createdAt,
        phase: s.phase,
        round: s.round,
        seats: Array.isArray(s.seats) ? s.seats.length : 0,
        hasReview: !!s.review,
        termination: s.termination?.reason ?? null,
      });
    } catch {
      // ignore broken files
    }
  }
  out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  return out;
}
