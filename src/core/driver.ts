// 模型驱动接口 + 动作包解析
import type { MeetingState, ModelDef, Seat } from './types.ts';

export interface DriverRequest {
  state: MeetingState;
  /** 席位调用时是该席位；复盘调用时为 null */
  seat: Seat | null;
  model: ModelDef;
  round: number;
  prompt: string;
  /** 可选：这次调用允许的最大输出 token（复盘 JSON 需要比席位动作更大的额度） */
  maxTokens?: number;
  /** 可选：流式回调（已累计的正文, 已累计的思考）—— 给前端实时看 */
  onDelta?: (content: string, reasoning?: string) => void;
}

export interface DriverResponse {
  text: string;
  usage: { input: number; output: number };
  error?: string;
}

export interface ModelDriver {
  name: string;
  complete(req: DriverRequest): Promise<DriverResponse>;
}

export interface ParsedActions {
  actions: unknown[];
  error?: boolean;
}

/** 从模型输出里宽容地抽取动作包：允许 ```json 代码块、前后废话、直接给数组或单个动作对象 */
export function parseActions(text: string): ParsedActions {
  let t = String(text ?? '').trim();
  if (!t) return { actions: [] };
  // 去掉 markdown 代码块围栏
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(t);
  if (fence) t = fence[1].trim();
  const parsed = parseJsonLoose(t);
  if (parsed == null) return { actions: [], error: true };
  if (Array.isArray(parsed)) return { actions: parsed };
  if (typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.actions)) return { actions: obj.actions };
    if (typeof obj.type === 'string') return { actions: [obj] };
  }
  return { actions: [], error: true };
}

export function parseJsonLoose(text: string): unknown {
  let t = String(text ?? '').trim();
  if (!t) return null;
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(t);
  if (fence) t = fence[1].trim();
  try {
    return JSON.parse(t);
  } catch {
    const start = t.indexOf('{');
    const end = t.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(t.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}
