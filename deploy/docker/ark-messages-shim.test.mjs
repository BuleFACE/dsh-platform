/**
 * 29 批 I-00 · ARK Messages 垫片的协议翻译单测。
 * 只覆盖纯函数（请求映射 / 流式事件翻译），HTTP 与上游由五条验收在集群上实测。
 * 运行：node --test deploy/docker/ark-messages-shim.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createStreamTranslator,
  stopReasonOf,
  textOfBlocks,
  toOpenAI,
  toOpenAIMessages,
  toOpenAITools,
  toOpenAIToolChoice,
} from './ark-messages-shim.mjs';

const WRITE_TOOL = {
  name: 'write_file',
  description: 'write a file',
  input_schema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] },
};

/** 收集一次「OpenAI 流」经翻译后给出的事件序列（不含 message_start）。 */
function runStream(chunks) {
  const translator = createStreamTranslator('glm-test');
  translator.start();
  const events = [];
  for (const chunk of chunks) events.push(...translator.feed(chunk));
  events.push(...translator.end());
  return events;
}

const reasoning = (text) => ({ choices: [{ delta: { reasoning_content: text } }] });
const content = (text) => ({ choices: [{ delta: { content: text } }] });
const toolChunk = (index, id, name, args) => ({
  choices: [{ delta: { tool_calls: [{ index, ...id === null ? {} : { id }, function: { ...name === null ? {} : { name }, arguments: args } }] } }],
});
const finish = (reason, usage) => ({ choices: [{ delta: {}, finish_reason: reason }], ...usage === undefined ? {} : { usage } });

test('textOfBlocks 只取 text 块', () => {
  assert.equal(textOfBlocks('abc'), 'abc');
  assert.equal(textOfBlocks([{ type: 'thinking', thinking: 'x' }, { type: 'text', text: 'a' }, { type: 'text', text: 'b' }]), 'ab');
  assert.equal(textOfBlocks(undefined), '');
});

test('toOpenAITools 把 input_schema 搬到 function.parameters，空数组整字段不发', () => {
  const tools = toOpenAITools([WRITE_TOOL]);
  assert.deepEqual(tools, [{
    type: 'function',
    function: { name: 'write_file', description: 'write a file', parameters: WRITE_TOOL.input_schema },
  }]);
  assert.equal(toOpenAITools([]), undefined);
  assert.equal(toOpenAITools(undefined), undefined);
  assert.equal(toOpenAITools([{ name: '' }]), undefined);
  // description 缺失不带空串
  assert.deepEqual(Object.keys(toOpenAITools([{ name: 't', input_schema: { type: 'object' } }])[0].function), ['name', 'parameters']);
});

test('toOpenAIToolChoice 语义映射', () => {
  assert.equal(toOpenAIToolChoice('auto'), 'auto');
  assert.equal(toOpenAIToolChoice('any'), 'required');
  assert.equal(toOpenAIToolChoice({ type: 'any' }), 'required');
  assert.deepEqual(toOpenAIToolChoice({ type: 'tool', name: 'write_file' }), { type: 'function', function: { name: 'write_file' } });
  assert.equal(toOpenAIToolChoice(undefined), undefined);
  assert.equal(toOpenAIToolChoice({ type: 'unknown' }), undefined);
});

test('toOpenAI 透传 max_tokens / temperature / stop_sequences，缺省不发 max_tokens', () => {
  const request = toOpenAI({
    model: 'glm-test',
    max_tokens: 256000,
    temperature: 0.3,
    stop_sequences: ['</stop>', ''],
    system: 'be brief',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    tools: [WRITE_TOOL],
    tool_choice: { type: 'any' },
  });
  assert.equal(request.model, 'glm-test');
  assert.equal(request.max_tokens, 256000);
  assert.equal(request.temperature, 0.3);
  assert.deepEqual(request.stop, ['</stop>']);
  assert.equal(request.tool_choice, 'required');
  assert.equal(request.stream, true);
  assert.equal(request.messages[0].role, 'system');
  assert.equal(request.messages[1].content, 'hi');

  const bare = toOpenAI({ model: 'm', messages: [] });
  assert.equal('max_tokens' in bare, false);
  assert.equal('tools' in bare, false);
});

test('toOpenAIMessages：assistant tool_use→tool_calls、user tool_result→role:tool、thinking 丢弃', () => {
  const messages = toOpenAIMessages({
    messages: [
      { role: 'assistant', content: [{ type: 'thinking', thinking: '想一下' }, { type: 'text', text: '我来写' }] },
      { role: 'user', content: [{ type: 'text', text: '继续' }] },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'plan' },
          { type: 'tool_use', id: 'call_a', name: 'write_file', input: { path: 'hello.py', content: 'print(1)\n' } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'call_a', content: [{ type: 'text', text: 'ok' }] },
          { type: 'text', text: '然后呢' },
        ],
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_b', is_error: true, content: 'boom' }] },
    ],
  });
  assert.deepEqual(messages[0], { role: 'assistant', content: '我来写' });
  assert.deepEqual(messages[1], { role: 'user', content: '继续' });
  assert.equal(messages[2].role, 'assistant');
  assert.equal(messages[2].content, null);
  assert.deepEqual(messages[2].tool_calls, [{
    id: 'call_a',
    type: 'function',
    function: { name: 'write_file', arguments: JSON.stringify({ path: 'hello.py', content: 'print(1)\n' }) },
  }]);
  assert.deepEqual(messages[3], { role: 'tool', tool_call_id: 'call_a', content: 'ok' });
  assert.deepEqual(messages[4], { role: 'user', content: '然后呢' });
  assert.deepEqual(messages[5], { role: 'tool', tool_call_id: 'call_b', content: 'ERROR: boom' });
  // thinking-only 的 assistant 轮不会产出消息
  assert.equal(messages.length, 6);
});

test('stopReasonOf 映射', () => {
  assert.equal(stopReasonOf('tool_calls'), 'tool_use');
  assert.equal(stopReasonOf('length'), 'max_tokens');
  assert.equal(stopReasonOf('stop'), 'end_turn');
  assert.equal(stopReasonOf(undefined), 'end_turn');
});

test('纯聊天回归：thinking 在前、text 在后、stop_reason=end_turn、无工具块', () => {
  const events = runStream([
    reasoning('想到'),
    reasoning('了'),
    content('你好'),
    content('呀'),
    finish('stop', { prompt_tokens: 11, completion_tokens: 7 }),
  ]);
  const starts = events.filter((e) => e.type === 'content_block_start');
  assert.equal(starts.length, 2);
  assert.deepEqual(starts.map((e) => e.content_block.type), ['thinking', 'text']);
  assert.deepEqual(starts.map((e) => e.index), [0, 1]);

  const order = events.map((e) => e.type);
  assert.equal(order.at(-1), 'message_stop');
  assert.equal(order.at(-2), 'message_delta');

  // 每个 start 都有对应的 stop，且 message_delta 之前全部关闭
  const stops = events.filter((e) => e.type === 'content_block_stop').map((e) => e.index);
  assert.deepEqual(stops, [0, 1]);
  const deltaIndex = order.indexOf('message_delta');
  assert.ok(events.slice(0, deltaIndex).filter((e) => e.type === 'content_block_start').length
    === events.slice(0, deltaIndex).filter((e) => e.type === 'content_block_stop').length);

  const messageDelta = events.find((e) => e.type === 'message_delta');
  assert.equal(messageDelta.delta.stop_reason, 'end_turn');
  // usage 与修前一致：只带 output_tokens（不新增 input_tokens，保证纯聊天逐字一致）
  assert.deepEqual(messageDelta.usage, { output_tokens: 7 });
  assert.equal(events.some((e) => e.content_block?.type === 'tool_use'), false);
});

test('单次工具调用：tool_use 块 id/name 非空，参数靠 partial_json 拼成合法 JSON，stop_reason=tool_use', () => {
  const events = runStream([
    reasoning('先写文件'),
    toolChunk(0, 'call_7f', 'write_file', '{"pa'),
    toolChunk(0, null, null, 'th":"hello.py",'),
    toolChunk(0, null, null, '"content":"print(1)\\n"}'),
    finish('tool_calls', { prompt_tokens: 100, completion_tokens: 40 }),
  ]);

  const start = events.find((e) => e.type === 'content_block_start' && e.content_block.type === 'tool_use');
  assert.ok(start, 'must emit a tool_use block');
  assert.equal(start.content_block.id, 'call_7f');
  assert.equal(start.content_block.name, 'write_file');
  assert.deepEqual(start.content_block.input, {});

  const partial = events
    .filter((e) => e.type === 'content_block_delta' && e.delta.type === 'input_json_delta')
    .map((e) => e.delta.partial_json)
    .join('');
  assert.deepEqual(JSON.parse(partial), { path: 'hello.py', content: 'print(1)\n' });

  // 正文块必须先关闭才能开工具块（块不交叉）
  const toolStartAt = events.indexOf(start);
  const textStopsBefore = events.slice(0, toolStartAt).filter((e) => e.type === 'content_block_stop');
  assert.equal(textStopsBefore.length, 1, 'reasoning block must be closed before tool block opens');

  assert.equal(events.find((e) => e.type === 'message_delta').delta.stop_reason, 'tool_use');
});

test('name 晚到：先攒参数，name 到齐后才开块并补发已攒片段', () => {
  const events = runStream([
    toolChunk(0, 'call_9', null, '{"path":'),
    toolChunk(0, null, 'write_file', '"hello.py"}'),
    finish('tool_calls'),
  ]);
  const start = events.find((e) => e.type === 'content_block_start' && e.content_block.type === 'tool_use');
  assert.equal(start.content_block.name, 'write_file');
  const partial = events
    .filter((e) => e.type === 'content_block_delta' && e.delta.type === 'input_json_delta')
    .map((e) => e.delta.partial_json)
    .join('');
  assert.deepEqual(JSON.parse(partial), { path: 'hello.py' });
});

test('一轮两次工具调用：两个块 id 不串、不交叉、参数各自完整', () => {
  const events = runStream([
    toolChunk(0, 'call_a', 'write_file', '{"path":"a.txt",'),
    toolChunk(0, null, null, '"content":"A"}'),
    toolChunk(1, 'call_b', 'write_file', '{"path":"b.txt",'),
    toolChunk(1, null, null, '"content":"B"}'),
    finish('tool_calls'),
  ]);

  const starts = events.filter((e) => e.type === 'content_block_start');
  assert.equal(starts.length, 2);
  assert.deepEqual(starts.map((e) => e.content_block.id), ['call_a', 'call_b']);
  assert.deepEqual(starts.map((e) => e.index), [0, 1]);

  // 块序号严格递增，且每个 delta/stop 都指向当前唯一打开的块
  let openIndex = null;
  const bodies = new Map();
  for (const event of events) {
    if (event.type === 'content_block_start') {
      assert.equal(openIndex, null, `block ${event.index} opened while ${openIndex} still open`);
      openIndex = event.index;
      bodies.set(event.index, '');
    } else if (event.type === 'content_block_delta') {
      assert.equal(event.index, openIndex, 'delta outside the open block');
      if (event.delta.type === 'input_json_delta') bodies.set(openIndex, bodies.get(openIndex) + event.delta.partial_json);
    } else if (event.type === 'content_block_stop') {
      assert.equal(event.index, openIndex, 'stop for a block that is not open');
      openIndex = null;
    }
  }
  assert.equal(openIndex, null, 'all blocks closed before message_stop');
  assert.deepEqual(JSON.parse(bodies.get(0)), { path: 'a.txt', content: 'A' });
  assert.deepEqual(JSON.parse(bodies.get(1)), { path: 'b.txt', content: 'B' });
  assert.equal(events.find((e) => e.type === 'message_delta').delta.stop_reason, 'tool_use');
});

test('并行工具调用乱序到达也不交叉（靠后 index 先到）', () => {
  const events = runStream([
    toolChunk(1, 'call_b', 'write_file', '{"path":"b.txt","content":"B"}'),
    toolChunk(0, 'call_a', 'write_file', '{"path":"a.txt","content":"A"}'),
    finish('tool_calls'),
  ]);
  const starts = events.filter((e) => e.type === 'content_block_start');
  assert.equal(starts.length, 2);
  assert.deepEqual(starts.map((e) => e.content_block.id), ['call_b', 'call_a']);
  // 两个工具块参数都完整
  const partials = events.filter((e) => e.delta?.type === 'input_json_delta').map((e) => e.delta.partial_json);
  assert.deepEqual(partials.map((p) => JSON.parse(p).path), ['b.txt', 'a.txt']);
});

test('模型给 stop 但已经产出工具块时以 tool_use 收尾（引擎只看 stop_reason）', () => {
  const events = runStream([
    toolChunk(0, 'call_x', 'write_file', '{}'),
    finish('stop'),
  ]);
  assert.equal(events.find((e) => e.type === 'message_delta').delta.stop_reason, 'tool_use');
});

test('缺 id 用 call_<index> 兜底，保证引擎不判 malformed', () => {
  const events = runStream([
    toolChunk(3, null, 'write_file', '{}'),
    finish('tool_calls'),
  ]);
  const start = events.find((e) => e.type === 'content_block_start');
  assert.equal(start.content_block.id, 'call_3');
  assert.equal(start.content_block.name, 'write_file');
});

test('max_tokens 截断：stop_reason=max_tokens 而非 tool_use', () => {
  const events = runStream([
    toolChunk(0, 'call_t', 'write_file', '{"path":"x'),
    finish('length'),
  ]);
  assert.equal(events.find((e) => e.type === 'message_delta').delta.stop_reason, 'max_tokens');
});
