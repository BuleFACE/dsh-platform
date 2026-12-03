/**
 * 24 批 Phase 2 · ARK Messages 协议垫片（最小改动适配层，披露于 24 批报告）。
 * 根因：rc.3 闭包 deepseek provider 仅说 Anthropic Messages 协议（x-api-key/Authorization＋messages SSE），
 * 而组织方 ARK 模型端点仅 OpenAI 兼容（/chat/completions＋reasoning_content）。垫片做协议翻译：
 *
 * 入站 Anthropic Messages（闭包→垫片）→ 出站 OpenAI chat/completions（垫片→ARK）：
 *   - system → system；messages 的 text 块 → content；thinking 块丢弃（不回传 reasoning，避免上游 400）；
 *   - assistant 的 tool_use 块 → tool_calls（content 置空）；
 *   - user 的 tool_result 块 → 独立的 role:"tool" 消息（is_error 以 ERROR 前缀标注，OpenAI 无对应字段）；
 *   - tools(input_schema) → tools[].function.parameters；tool_choice 按 Anthropic 语义映射；
 *   - max_tokens / temperature 透传，stop_sequences → stop（不再写死 1024 截断长回答）。
 *
 * 出站 OpenAI 流（ARK→垫片）→ 入站 Anthropic SSE（垫片→闭包）：
 *   - reasoning_content → thinking 块（thinking_delta），content → text 块（text_delta）；
 *   - delta.tool_calls[i] → tool_use 块：首帧发 content_block_start（id/name 必填，缺 id 用 call_<index> 兜底），
 *     参数只靠 input_json_delta.partial_json 累积（引擎仅在收到过 partial_json 时才采用最终 arguments）；
 *   - finish_reason 映射 stop_reason：tool_calls→tool_use、length→max_tokens、其余→end_turn；
 *   - 块严格串行：关旧块才开新块，message_stop 前所有块已 content_block_stop 且 stop_reason 已定。
 *
 * 29 批 I-00：补全工具面。此前 tools/tool_choice 整包丢弃、tool_use/tool_result 被过滤成空串、
 * delta.tool_calls 直接忽略，导致引擎永远看不到 tool_call，管家/门户"输出停在冒号"。
 *
 * 凭据仅从进程 env 读取（ARK_KEY），不落盘、不回显、不入 git/报告/镜像。
 */
import http from 'node:http';
import { pathToFileURL } from 'node:url';

//#region 请求方向：Anthropic Messages → OpenAI chat/completions

/** 取出 Anthropic content（字符串或块数组）里的纯文本；thinking/tool_* 块一律不参与。 */
export function textOfBlocks(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  let out = '';
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') out += block.text;
  }
  return out;
}

/** Anthropic tools([{name,description,input_schema}]) → OpenAI tools；空数组视为未声明（整字段不发）。 */
export function toOpenAITools(tools) {
  if (!Array.isArray(tools)) return undefined;
  const out = [];
  for (const tool of tools) {
    if (!tool || typeof tool.name !== 'string' || tool.name.length === 0) continue;
    const schema = tool.input_schema ?? tool.parameters;
    const parameters = schema && typeof schema === 'object' && !Array.isArray(schema)
      ? schema
      : { type: 'object', properties: {} };
    out.push({
      type: 'function',
      function: {
        name: tool.name,
        ...typeof tool.description === 'string' && tool.description.length > 0
          ? { description: tool.description }
          : {},
        parameters,
      },
    });
  }
  return out.length > 0 ? out : undefined;
}

/** Anthropic tool_choice → OpenAI tool_choice：auto→auto、any→required、none→none、{type:'tool',name}→指定函数。 */
export function toOpenAIToolChoice(choice) {
  if (typeof choice === 'string') {
    if (choice === 'any' || choice === 'required') return 'required';
    if (choice === 'auto' || choice === 'none') return choice;
    return undefined;
  }
  if (!choice || typeof choice !== 'object') return undefined;
  if (choice.type === 'auto') return 'auto';
  if (choice.type === 'any') return 'required';
  if (choice.type === 'none') return 'none';
  if (choice.type === 'tool' && typeof choice.name === 'string' && choice.name.length > 0) {
    return { type: 'function', function: { name: choice.name } };
  }
  return undefined;
}

/** assistant 消息里的 tool_use 块 → OpenAI tool_calls（id/name 缺失的块跳过，无法在 OpenAI 侧表达）。 */
function toOpenAIToolCalls(blocks) {
  const calls = [];
  for (const block of blocks) {
    if (!block || block.type !== 'tool_use') continue;
    if (typeof block.id !== 'string' || block.id.length === 0) continue;
    if (typeof block.name !== 'string' || block.name.length === 0) continue;
    const input = block.input && typeof block.input === 'object' && !Array.isArray(block.input) ? block.input : {};
    calls.push({ id: block.id, type: 'function', function: { name: block.name, arguments: JSON.stringify(input) } });
  }
  return calls;
}

/** user 消息里的 tool_result 块 → 独立 role:"tool" 消息（is_error 用 ERROR 前缀标注）。 */
function toOpenAIToolResults(blocks) {
  const out = [];
  for (const block of blocks) {
    if (!block || block.type !== 'tool_result') continue;
    if (typeof block.tool_use_id !== 'string' || block.tool_use_id.length === 0) continue;
    const body = textOfBlocks(block.content);
    out.push({
      role: 'tool',
      tool_call_id: block.tool_use_id,
      content: block.is_error === true ? `ERROR: ${body}` : body,
    });
  }
  return out;
}

/** Anthropic messages → OpenAI messages。 */
export function toOpenAIMessages(body) {
  const messages = [];
  const system = body.system === undefined || body.system === null ? '' : textOfBlocks(body.system);
  if (system.length > 0) messages.push({ role: 'system', content: system });
  const source = Array.isArray(body.messages) ? body.messages : [];
  for (const message of source) {
    if (!message || typeof message !== 'object') continue;
    const blocks = Array.isArray(message.content) ? message.content : null;
    if (message.role === 'assistant') {
      const text = textOfBlocks(message.content);
      const calls = blocks === null ? [] : toOpenAIToolCalls(blocks);
      if (calls.length > 0) messages.push({ role: 'assistant', content: text.length > 0 ? text : null, tool_calls: calls });
      else if (text.length > 0) messages.push({ role: 'assistant', content: text });
      // 只有 thinking 没有正文的 assistant 轮直接丢弃：reasoning 不回传上游。
      continue;
    }
    if (blocks !== null) messages.push(...toOpenAIToolResults(blocks));
    const text = textOfBlocks(message.content);
    if (text.length > 0) messages.push({ role: 'user', content: text });
  }
  return messages;
}

/** 完整请求体翻译。max_tokens 缺失时不发（不再兜 1024）。 */
export function toOpenAI(body) {
  const request = {
    model: body.model,
    messages: toOpenAIMessages(body),
    stream: true,
    stream_options: { include_usage: true },
  };
  if (typeof body.max_tokens === 'number' && Number.isFinite(body.max_tokens) && body.max_tokens >= 1) {
    request.max_tokens = Math.floor(body.max_tokens);
  }
  if (typeof body.temperature === 'number' && Number.isFinite(body.temperature)) request.temperature = body.temperature;
  if (Array.isArray(body.stop_sequences)) {
    const stop = body.stop_sequences.filter((value) => typeof value === 'string' && value.length > 0);
    if (stop.length > 0) request.stop = stop;
  }
  const tools = toOpenAITools(body.tools);
  if (tools !== undefined) {
    request.tools = tools;
    const choice = toOpenAIToolChoice(body.tool_choice);
    if (choice !== undefined) request.tool_choice = choice;
  }
  return request;
}

//#endregion

//#region 响应方向：OpenAI 流 → Anthropic SSE

/** finish_reason → Anthropic stop_reason。 */
export function stopReasonOf(finishReason) {
  switch (finishReason) {
    case 'tool_calls':
    case 'function_call': return 'tool_use';
    case 'length': return 'max_tokens';
    case 'stop':
    case 'content_filter':
    case 'end_turn': return 'end_turn';
    default: return 'end_turn';
  }
}

/**
 * 流式翻译器：吃 OpenAI 的 chat.completion.chunk，吐 Anthropic messages SSE 事件对象。
 * 一次响应一个实例；start()/feed()/end() 返回「本次应写出的」事件数组，便于单测。
 */
export function createStreamTranslator(model) {
  const toolSlots = new Map();
  let wireIndex = -1;
  let openKind = null; // 'thinking' | 'text' | 'tool' | null
  let openToolKey = null;
  let finishReason;
  let finalUsage;
  let sawTool = false;
  const warnings = [];

  const closeOpen = (events) => {
    if (openKind === null) return;
    events.push({ type: 'content_block_stop', index: wireIndex });
    if (openKind === 'tool' && openToolKey !== null) {
      const slot = toolSlots.get(openToolKey);
      if (slot) slot.closed = true;
    }
    openKind = null;
    openToolKey = null;
  };

  const openBlock = (events, kind, block) => {
    closeOpen(events);
    wireIndex += 1;
    openKind = kind;
    events.push({ type: 'content_block_start', index: wireIndex, content_block: block });
  };

  const start = () => [{
    type: 'message_start',
    message: {
      id: `msg_shim_${Date.now().toString(36)}`,
      type: 'message',
      role: 'assistant',
      model: model ?? 'ark',
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    },
  }];

  const feed = (raw) => {
    const events = [];
    const choice = (Array.isArray(raw.choices) ? raw.choices[0] : undefined) ?? {};
    const delta = choice.delta && typeof choice.delta === 'object' ? choice.delta : {};
    if (choice.finish_reason) finishReason = choice.finish_reason;
    if (raw.usage && typeof raw.usage === 'object') finalUsage = raw.usage;

    const reasoning = typeof delta.reasoning_content === 'string' ? delta.reasoning_content : '';
    if (reasoning.length > 0) {
      if (openKind !== 'thinking') openBlock(events, 'thinking', { type: 'thinking', thinking: '', signature: '' });
      events.push({ type: 'content_block_delta', index: wireIndex, delta: { type: 'thinking_delta', thinking: reasoning } });
    }

    const text = typeof delta.content === 'string' ? delta.content : '';
    if (text.length > 0) {
      if (openKind !== 'text') openBlock(events, 'text', { type: 'text', text: '' });
      events.push({ type: 'content_block_delta', index: wireIndex, delta: { type: 'text_delta', text } });
    }

    const toolDeltas = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
    for (let position = 0; position < toolDeltas.length; position += 1) {
      const toolDelta = toolDeltas[position];
      if (!toolDelta || typeof toolDelta !== 'object') continue;
      const key = Number.isSafeInteger(toolDelta.index) ? toolDelta.index : position;
      let slot = toolSlots.get(key);
      if (slot === undefined) {
        slot = { key, id: '', name: '', pending: '', late: '', announced: false, closed: false };
        toolSlots.set(key, slot);
      }
      if (typeof toolDelta.id === 'string' && toolDelta.id.length > 0 && slot.id.length === 0) slot.id = toolDelta.id;
      const call = toolDelta.function && typeof toolDelta.function === 'object' ? toolDelta.function : {};
      if (typeof call.name === 'string' && call.name.length > 0) slot.name += call.name;
      const fragment = typeof call.arguments === 'string' ? call.arguments : '';

      if (!slot.announced) {
        // 先攒到 id/name 齐（引擎对空 id/name 判 malformed），齐了再开块，一次性补发攒下的参数片段。
        if (slot.name.length === 0) {
          slot.pending += fragment;
          continue;
        }
        if (slot.closed) {
          slot.late += fragment;
          warnings.push(`late tool delta for sealed index ${key}`);
          continue;
        }
        openBlock(events, 'tool', {
          type: 'tool_use',
          id: slot.id.length > 0 ? slot.id : `call_${key}`,
          name: slot.name,
          input: {},
        });
        openToolKey = key;
        slot.announced = true;
        sawTool = true;
        const first = slot.pending + fragment;
        slot.pending = '';
        if (first.length > 0) {
          events.push({ type: 'content_block_delta', index: wireIndex, delta: { type: 'input_json_delta', partial_json: first } });
        }
        continue;
      }

      if (openKind === 'tool' && openToolKey === key) {
        if (fragment.length > 0) {
          events.push({ type: 'content_block_delta', index: wireIndex, delta: { type: 'input_json_delta', partial_json: fragment } });
        }
        continue;
      }
      // 该 index 的块已关（被更靠后的 index 或正文顶掉），Anthropic 协议不允许重开同名块，只能兜底记录。
      if (fragment.length > 0) {
        slot.late += fragment;
        warnings.push(`late tool delta for sealed index ${key}`);
      }
    }
    return events;
  };

  const end = () => {
    const events = [];
    // 收尾补齐：name 齐但还没轮到开块的 index（并行 tool_calls 时靠后那几条）按 index 顺序整体发出。
    const keys = [...toolSlots.keys()].sort((a, b) => a - b);
    for (const key of keys) {
      const slot = toolSlots.get(key);
      if (slot === undefined || slot.announced) continue;
      if (slot.closed) continue;
      if (slot.name.length === 0) {
        if (slot.pending.length > 0) warnings.push(`tool index ${key} has arguments but no name`);
        continue;
      }
      openBlock(events, 'tool', {
        type: 'tool_use',
        id: slot.id.length > 0 ? slot.id : `call_${key}`,
        name: slot.name,
        input: {},
      });
      openToolKey = key;
      slot.announced = true;
      sawTool = true;
      const body = slot.pending + slot.late;
      slot.pending = '';
      if (body.length > 0) {
        events.push({ type: 'content_block_delta', index: wireIndex, delta: { type: 'input_json_delta', partial_json: body } });
      }
      closeOpen(events);
    }
    closeOpen(events);

    let stopReason = stopReasonOf(finishReason);
    // 有工具块却给了 end_turn 时以工具为准：引擎按 stop_reason 判定是否有工具调用。
    if (sawTool && stopReason === 'end_turn') stopReason = 'tool_use';

    // 只保留 output_tokens：input_tokens 照旧留 0，纯聊天路径的 usage 与修前逐字一致。
    const outputTokens = typeof finalUsage?.completion_tokens === 'number' ? finalUsage.completion_tokens : undefined;
    const usage = Number.isSafeInteger(outputTokens) && outputTokens >= 0 ? { output_tokens: outputTokens } : {};

    events.push({ type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage });
    events.push({ type: 'message_stop' });
    return events;
  };

  return { start, feed, end, warnings };
}

//#endregion

//#region HTTP 服务

function writeEvents(res, events) {
  for (const event of events) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
}

/** 解析上游 SSE 行缓冲，返回 [{event, done}]。 */
function parseLines(buffer) {
  const events = [];
  let rest = buffer;
  let index;
  while ((index = rest.indexOf('\n')) >= 0) {
    const line = rest.slice(0, index).trim();
    rest = rest.slice(index + 1);
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (payload === '[DONE]') {
      events.push({ done: true });
      continue;
    }
    try {
      events.push({ done: false, value: JSON.parse(payload) });
    } catch {
      // 上游偶发非 JSON 心跳行，跳过。
    }
  }
  return { events, rest };
}

function startServer() {
  const upstreamBase = (process.env.ARK_UPSTREAM ?? '').replace(/\/+$/, '');
  const key = process.env.ARK_KEY ?? '';
  const port = Number(process.env.SHIM_PORT ?? 3901);
  if (!upstreamBase || !key) {
    console.error('[shim] ARK_UPSTREAM / ARK_KEY 必填');
    process.exit(1);
  }

  const server = http.createServer((req, res) => {
    if (req.method !== 'POST') { res.statusCode = 405; res.end(); return; }
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', async () => {
      let body;
      try { body = JSON.parse(raw); } catch { res.statusCode = 400; res.end('bad json'); return; }
      let translated;
      try { translated = toOpenAI(body); } catch (error) {
        res.statusCode = 400;
        res.end(`translate failed: ${String(error)}`);
        return;
      }
      const upstream = await fetch(`${upstreamBase}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify(translated),
      }).catch((error) => {
        res.statusCode = 502;
        res.end(String(error));
        return null;
      });
      if (!upstream) return;
      if (!upstream.ok || !upstream.body) {
        const detail = await upstream.text().catch(() => '');
        // 错误体可能含请求回显，只保留状态码与前 4KB，凭据不经此路。
        res.statusCode = upstream.status || 502;
        res.end(detail.slice(0, 4096));
        return;
      }

      res.statusCode = 200;
      res.setHeader('content-type', 'text/event-stream');
      res.setHeader('cache-control', 'no-cache');
      res.setHeader('connection', 'keep-alive');

      const translator = createStreamTranslator(body.model);
      writeEvents(res, translator.start());

      const reader = upstream.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let aborted = false;
      res.on('close', () => { aborted = true; });

      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const parsed = parseLines(buffer);
          buffer = parsed.rest;
          for (const item of parsed.events) {
            if (item.done) continue;
            writeEvents(res, translator.feed(item.value));
          }
          if (aborted) break;
        }
        // 尾部可能残留没有换行的最后一帧。
        if (buffer.trim().length > 0) {
          const tail = parseLines(`${buffer}\n`);
          for (const item of tail.events) if (!item.done) writeEvents(res, translator.feed(item.value));
        }
      } catch (error) {
        console.error('[shim] upstream stream error:', String(error));
      }

      for (const warning of translator.warnings) console.error(`[shim] WARN ${warning}`);
      writeEvents(res, translator.end());
      res.end();
    });
  });

  server.listen(port, '127.0.0.1', () => console.log(`[shim] ark messages shim listening on 127.0.0.1:${port}`));
  return server;
}

const entry = process.argv[1];
const isMain = typeof entry === 'string' && entry.length > 0 && import.meta.url === pathToFileURL(entry).href;
if (isMain) startServer();

//#endregion
