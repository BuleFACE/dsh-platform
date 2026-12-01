/**
 * 24 批 Phase 2 · ARK Messages 协议垫片（最小改动适配层，披露于 24 批报告）。
 * 根因：rc.3 闭包 deepseek provider 仅说 Anthropic Messages 协议（x-api-key/Authorization＋messages SSE），
 * 而组织方 ARK 模型端点仅 OpenAI 兼容（/chat/completions＋reasoning_content）。垫片做协议翻译：
 * 入站 Anthropic Messages（闭包→垫片）→ 出站 OpenAI chat/completions（垫片→ARK），
 * 并把 OpenAI 流里的 reasoning_content 映射为 anthropic `reasoning` 内容块（thinking_delta），
 * content 映射为 `text` 块（text_delta），保证思考文本与正文在闭包事件层即分离。
 * 凭据仅从进程 env 读取（ARK_KEY），不落盘、不回显、不入 git/报告/镜像。
 */
import http from 'node:http';

const UPSTREAM = (process.env.ARK_UPSTREAM ?? '').replace(/\/+$/, '');
const KEY = process.env.ARK_KEY ?? '';
const PORT = Number(process.env.SHIM_PORT ?? 3901);
if (!UPSTREAM || !KEY) {
  console.error('[shim] ARK_UPSTREAM / ARK_KEY 必填');
  process.exit(1);
}

function blockText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.filter((b) => b && b.type === 'text').map((b) => b.text ?? '').join('');
  }
  return '';
}

function toOpenAI(body) {
  const messages = [];
  if (body.system) {
    const sys = typeof body.system === 'string' ? body.system : blockText(body.system);
    if (sys) messages.push({ role: 'system', content: sys });
  }
  for (const m of body.messages ?? []) {
    messages.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content: blockText(m.content) });
  }
  return {
    model: body.model,
    messages,
    max_tokens: body.max_tokens ?? 1024,
    stream: true,
    stream_options: { include_usage: true },
  };
}

function sse(res, obj) {
  res.write(`event: ${obj.type}\ndata: ${JSON.stringify(obj)}\n\n`);
}

const server = http.createServer((req, res) => {
  if (req.method !== 'POST') { res.statusCode = 405; res.end(); return; }
  let raw = '';
  req.on('data', (d) => { raw += d; });
  req.on('end', async () => {
    let body;
    try { body = JSON.parse(raw); } catch { res.statusCode = 400; res.end('bad json'); return; }
    const upstream = await fetch(`${UPSTREAM}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` },
      body: JSON.stringify(toOpenAI(body)),
    }).catch((e) => { res.statusCode = 502; res.end(String(e)); return null; });
    if (!upstream) return;
    if (!upstream.ok || !upstream.body) {
      const t = await upstream.text().catch(() => '');
      res.statusCode = upstream.status || 502; res.end(t); return;
    }
    res.statusCode = 200;
    res.setHeader('content-type', 'text/event-stream');
    res.setHeader('cache-control', 'no-cache');
    sse(res, {
      type: 'message_start',
      message: {
        id: 'msg_shim_' + Date.now().toString(36), type: 'message', role: 'assistant',
        model: body.model ?? 'ark', content: [], stop_reason: null, stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    });
    const reader = upstream.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let blockIdx = -1;
    let openType = null; // 'reasoning' | 'text'
    let outTokens = 0;
    const closeBlock = () => { if (openType !== null) { sse(res, { type: 'content_block_stop', index: blockIdx }); openType = null; } };
    const openBlock = (type) => {
      closeBlock();
      blockIdx += 1; openType = type;
      sse(res, {
        type: 'content_block_start', index: blockIdx,
        content_block: type === 'reasoning' ? { type: 'thinking', thinking: '', signature: '' } : { type: 'text', text: '' },
      });
    };
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') continue;
        let ev; try { ev = JSON.parse(payload); } catch { continue; }
        const choice = (ev.choices ?? [])[0];
        const delta = choice?.delta ?? {};
        if (ev.usage?.completion_tokens) outTokens = ev.usage.completion_tokens;
        const reasoning = typeof delta.reasoning_content === 'string' ? delta.reasoning_content : '';
        const text = typeof delta.content === 'string' ? delta.content : '';
        if (reasoning) {
          if (openType !== 'reasoning') openBlock('reasoning');
          sse(res, { type: 'content_block_delta', index: blockIdx, delta: { type: 'thinking_delta', thinking: reasoning } });
        }
        if (text) {
          if (openType !== 'text') openBlock('text');
          sse(res, { type: 'content_block_delta', index: blockIdx, delta: { type: 'text_delta', text } });
        }
      }
    }
    closeBlock();
    sse(res, { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: outTokens } });
    sse(res, { type: 'message_stop' });
    res.end();
  });
});
server.listen(PORT, '127.0.0.1', () => console.log(`[shim] ark messages shim listening on 127.0.0.1:${PORT}`));
