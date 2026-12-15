import { NextRequest } from 'next/server';

// DeepSeek 官方接口，OpenAI 兼容协议。Key 只从服务端环境变量读，绝不进仓库、绝不下发到浏览器。
// 模型用 deepseek-flash：控制台显示名 deepseek-v4.1flash-1214 不是 API 模型名，直接传会被拒。
const AI_URL = 'https://api.deepseek.com/chat/completions';
const AI_MODEL = 'deepseek-flash';

export const runtime = 'nodejs';
export const maxDuration = 60;

interface StarLike { name?: string; type?: string; siHua?: string; brightnessRaw?: string }
interface PalaceLike { name?: string; stars?: StarLike[]; isEmpty?: boolean; borrowedStars?: string[]; daXianAge?: [number, number] }
interface ChartLike {
  birthInfo?: { gender?: string; year?: number; month?: number; day?: number; hour?: number };
  lunarInfo?: { fourPillars?: string[] };
  wuxingJuName?: string;
  yinYangGender?: string;
  mingZhu?: string;
  shenZhu?: string;
  palaces?: PalaceLike[];
}

const HOUR_BRANCH = ['子', '丑', '寅', '卯', '辰', '巳', '午', '未', '申', '酉', '戌', '亥'];

// 把整张命盘压成纯文本喂给模型。前端传来的 chart 很大且含派生字段，这里只留解读需要的。
export function chartToText(chart: ChartLike): string {
  const b = chart.birthInfo ?? {};
  const gender = b.gender === 'male' ? '男' : b.gender === 'female' ? '女' : '未知';
  const hour = typeof b.hour === 'number' ? `${HOUR_BRANCH[b.hour] ?? b.hour}时` : '时辰不详';
  const pillars = chart.lunarInfo?.fourPillars?.join(' ') ?? '';
  const head = [
    `性别：${gender}`,
    b.year ? `公历：${b.year}年${b.month}月${b.day}日 ${hour}` : '',
    pillars ? `四柱：${pillars}` : '',
    chart.wuxingJuName ? `五行局：${chart.wuxingJuName}` : '',
    chart.yinYangGender ? `阴阳：${chart.yinYangGender}` : '',
    chart.mingZhu ? `命主：${chart.mingZhu}` : '',
    chart.shenZhu ? `身主：${chart.shenZhu}` : '',
  ].filter(Boolean).join('；');

  const palaces = (chart.palaces ?? []).map(p => {
    const majors = (p.stars ?? [])
      .filter(s => s.type === 'major' || s.siHua)
      .map(s => `${s.name}${s.siHua ? `化${s.siHua}` : ''}${s.brightnessRaw ? `(${s.brightnessRaw})` : ''}`)
      .join('、');
    const extra = p.isEmpty ? `（空宫，借${(p.borrowedStars ?? []).join('、') || '对宫'}）` : '';
    const dx = p.daXianAge ? ` 大限${p.daXianAge[0]}-${p.daXianAge[1]}` : '';
    return `${p.name ?? '宫'}：${majors || '无主星'}${extra}${dx}`;
  }).join('\n');

  return `${head}\n${palaces}`.slice(0, 6000);
}

const SYSTEM_PROMPT = `你是一位精研倪海厦《天纪》体系的紫微斗数老师。用户会给你一张已经排好的命盘和问题。
要求：
- 只依据给出的命盘作答，不编造盘里没有的星曜、四化或宫位。
- 用倪海厦的讲法：重四化飞化、宫干自化、三方四正，少用现代心理学术语。
- 用简体中文，分点说清楚，直接给结论再给依据。
- 这是命理文化探讨，不是医疗、法律或投资建议，涉及这些话题时点明仅供参考。`;

interface ChatMessage { role?: string; content?: string }

// 前端按 SSE 读：每行 `data: {"delta":{"text":"..."}}`，结束发 `data: [DONE]`。
function sse(obj: unknown): string {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

export async function POST(req: NextRequest) {
  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) {
    return new Response('AI 未配置：缺少 DEEPSEEK_API_KEY', { status: 503 });
  }

  let body: { chart?: ChartLike; messages?: ChatMessage[] };
  try {
    body = await req.json();
  } catch {
    return new Response('请求体不是合法 JSON', { status: 400 });
  }

  const messages = (body.messages ?? [])
    .filter(m => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
    .slice(-12)
    .map(m => ({ role: m.role as 'user' | 'assistant', content: m.content!.slice(0, 4000) }));

  if (messages.length === 0) {
    return new Response('缺少 messages', { status: 400 });
  }

  const upstream = await fetch(AI_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: AI_MODEL,
      stream: true,
      temperature: 0.7,
      messages: [
        { role: 'system', content: `${SYSTEM_PROMPT}\n\n命盘：\n${chartToText(body.chart ?? {})}` },
        ...messages,
      ],
    }),
  });

  if (!upstream.ok || !upstream.body) {
    const detail = await upstream.text().catch(() => '');
    console.error('deepseek interpret failed', upstream.status, detail.slice(0, 300));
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
            } catch { /* 跳过不完整的片段 */ }
          }
        }
        controller.enqueue(enc.encode('data: [DONE]\n\n'));
      } catch (err) {
        console.error('interpret stream error', err);
      } finally {
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
    },
  });
}
