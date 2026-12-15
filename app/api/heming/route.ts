import { NextRequest } from 'next/server';
import { chartToText } from '../interpret/route';

const AI_URL = 'https://api.deepseek.com/chat/completions';
const AI_MODEL = 'deepseek-flash';

export const runtime = 'nodejs';
export const maxDuration = 60;

function sse(obj: unknown): string {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

export async function POST(req: NextRequest) {
  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) return new Response('AI 未配置：缺少 DEEPSEEK_API_KEY', { status: 503 });

  let body: { chartA?: unknown; chartB?: unknown; question?: unknown };
  try {
    body = await req.json();
  } catch {
    return new Response('请求体不是合法 JSON', { status: 400 });
  }
  if (!body.chartA || !body.chartB) return new Response('缺少双方命盘', { status: 400 });

  const question = typeof body.question === 'string' && body.question.trim()
    ? body.question.trim().slice(0, 1000)
    : '请综合分析两人的合盘：性格互补、感情相处、事业合作与需要注意的矛盾点。';

  const upstream = await fetch(AI_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model: AI_MODEL,
      stream: true,
      temperature: 0.7,
      messages: [
        {
          role: 'system',
          content: '你是精研倪海厦《天纪》体系的紫微斗数老师，专门做两人合盘。只依据给出的两张命盘分析，不编造盘中没有的星曜。用简体中文，先给总体判断，再分点讲感情、相处、合作与冲突。这是命理文化探讨，不是情感或投资建议。',
        },
        {
          role: 'user',
          content: `甲方命盘：\n${chartToText(body.chartA as never)}\n\n乙方命盘：\n${chartToText(body.chartB as never)}\n\n问题：${question}`,
        },
      ],
    }),
  });

  if (!upstream.ok || !upstream.body) {
    const detail = await upstream.text().catch(() => '');
    console.error('deepseek heming failed', upstream.status, detail.slice(0, 300));
    return new Response('AI 服务暂时不可用', { status: 502 });
  }

  const decoder = new TextDecoder();
  const stream = new ReadableStream({
    async start(controller) {
      const reader = upstream.body!.getReader();
      let buf = '';
      const enc = new TextEncoder();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const lines = buf.split('\n');
          buf = lines.pop() ?? '';
          for (const raw of lines) {
            const line = raw.trim();
            if (!line.startsWith('data:')) continue;
            const data = line.slice(5).trim();
            if (data === '[DONE]') { controller.enqueue(enc.encode('data: [DONE]\n\n')); continue; }
            try {
              const text = JSON.parse(data)?.choices?.[0]?.delta?.content ?? '';
              if (text) controller.enqueue(enc.encode(sse({ delta: { text } })));
            } catch { /* 跳过不完整片段 */ }
          }
        }
        controller.enqueue(enc.encode('data: [DONE]\n\n'));
      } catch (err) {
        console.error('heming stream error', err);
      } finally {
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform' },
  });
}
