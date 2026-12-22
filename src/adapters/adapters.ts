// 模型适配器：mock / OpenAI 兼容 / Anthropic。key 只从环境变量读取，不落盘。
import type { MeetingState } from '../core/types.ts';
import type { DriverRequest, DriverResponse, ModelDriver } from '../core/driver.ts';
import { MockDriver } from '../core/mock-driver.ts';

function envKey(keyEnv: string | undefined, fallback: string): string {
  const name = keyEnv && keyEnv.trim() ? keyEnv.trim() : fallback;
  const v = process.env[name];
  if (!v) throw new Error(`缺少环境变量 ${name}`);
  return v;
}

const SYSTEM_PROMPT = '你在一个有硬规则的圆桌实验里扮演一个席位。严格按用户消息里的动作协议输出 JSON，不要输出多余文字。';

export class OpenAiCompatDriver implements ModelDriver {
  name = 'openai-compatible';
  async complete(req: DriverRequest): Promise<DriverResponse> {
    const m = req.model;
    const base = (m.baseUrl || process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
    const key = envKey(m.keyEnv, 'OPENAI_API_KEY');
    const streaming = typeof req.onDelta === 'function';
    const body: Record<string, unknown> = {
      model: m.apiModel || m.id,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: req.prompt },
      ],
      temperature: 0.8,
      max_tokens: req.maxTokens ?? 2048,
    };
    if (streaming) {
      body.stream = true;
      body.stream_options = { include_usage: true };
    }
    try {
      const res = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(180000),
      });
      if (!res.ok) {
        const t = await res.text().catch(() => '');
        return { text: '', usage: { input: 0, output: 0 }, error: `HTTP ${res.status}: ${t.slice(0, 300)}` };
      }
      if (streaming && res.body) {
        // SSE：边收边回调（onDelta(累计正文, 累计思考)）
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        let text = '';
        let reasoning = '';
        let u: { prompt_tokens?: number; completion_tokens?: number } | null = null;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          const lines = buf.split('\n');
          buf = lines.pop() ?? '';
          for (const line of lines) {
            const t = line.trim();
            if (!t.startsWith('data:')) continue;
            const payload = t.slice(5).trim();
            if (!payload || payload === '[DONE]') continue;
            try {
              const j = JSON.parse(payload) as any;
              const d = j?.choices?.[0]?.delta ?? {};
              if (typeof d.content === 'string') text += d.content;
              if (typeof d.reasoning_content === 'string') reasoning += d.reasoning_content;
              if (j?.usage) u = j.usage;
              req.onDelta?.(text, reasoning);
            } catch { /* 半个 JSON 就跳过 */ }
          }
        }
        return {
          text,
          usage: {
            input: Number(u?.prompt_tokens ?? Math.ceil(req.prompt.length / 4)),
            output: Number(u?.completion_tokens ?? Math.ceil(text.length / 4)),
          },
        };
      }
      const data = (await res.json()) as Record<string, any>;
      let text = data?.choices?.[0]?.message?.content ?? '';
      if (Array.isArray(text)) text = text.map((p: any) => (typeof p === 'string' ? p : p?.text ?? '')).join('');
      text = String(text);
      const usage = {
        input: Number(data?.usage?.prompt_tokens ?? Math.ceil(req.prompt.length / 4)),
        output: Number(data?.usage?.completion_tokens ?? Math.ceil(text.length / 4)),
      };
      return { text, usage };
    } catch (e) {
      return { text: '', usage: { input: 0, output: 0 }, error: e instanceof Error ? e.message : String(e) };
    }
  }
}

export class AnthropicDriver implements ModelDriver {
  name = 'anthropic';
  async complete(req: DriverRequest): Promise<DriverResponse> {
    const m = req.model;
    const base = (m.baseUrl || process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/+$/, '');
    const key = envKey(m.keyEnv, 'ANTHROPIC_API_KEY');
    const body = {
      model: m.apiModel || m.id,
      max_tokens: req.maxTokens ?? 2048,
      system: SYSTEM_PROMPT,
      messages: [{ role: 'user', content: req.prompt }],
    };
    try {
      const res = await fetch(`${base}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(120000),
      });
      if (!res.ok) {
        const t = await res.text().catch(() => '');
        return { text: '', usage: { input: 0, output: 0 }, error: `HTTP ${res.status}: ${t.slice(0, 300)}` };
      }
      const data = (await res.json()) as Record<string, any>;
      const parts = Array.isArray(data?.content) ? data.content : [];
      const text = parts.filter((p: any) => p?.type === 'text').map((p: any) => String(p.text ?? '')).join('');
      const usage = {
        input: Number(data?.usage?.input_tokens ?? Math.ceil(req.prompt.length / 4)),
        output: Number(data?.usage?.output_tokens ?? Math.ceil(text.length / 4)),
      };
      return { text, usage };
    } catch (e) {
      return { text: '', usage: { input: 0, output: 0 }, error: e instanceof Error ? e.message : String(e) };
    }
  }
}

/** 按模型池里每个模型的 provider 路由 */
export class RoutingDriver implements ModelDriver {
  name = 'routing';
  private mock = new MockDriver();
  async complete(req: DriverRequest): Promise<DriverResponse> {
    switch (req.model.provider) {
      case 'anthropic': return new AnthropicDriver().complete(req);
      case 'openai-compatible': return new OpenAiCompatDriver().complete(req);
      default: return this.mock.complete(req);
    }
  }
}

export function createDriver(_state: MeetingState): ModelDriver {
  return new RoutingDriver();
}
