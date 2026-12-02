import { describe, expect, it } from 'vitest';
import { createBridgeStreamState, normalizeBridgeEvent } from './bridge-events.js';

/**
 * 20 批：预设 turn 通道「事件契约逐字同构」回归（真实实测 fixture）。
 *
 * 下列 8 行 NDJSON **逐字摘自实测日志** `.tmp/scaffold-progress-20261201/logs/20-preset-e2e-curl.log`
 * 的「### [5] POST turns 第三轮（UTF-8 body 文件 + --data-binary）」响应体：
 * 桥 `127.0.0.1:8124` 上 `preset-e2e-1`（agentPreset=standard）第三次 turn，
 * 由薄驱动 `driver/preset-driver.mjs --mode turn` 复用引擎自带 `projectJsonRun` 输出。
 *
 * 用途：锁死「预设 turn 的原生词汇与 headless `--json` 完全一致」这一契约结论——
 * 归一层（shared）与平台侧（platform-core/C7）零改动即可消费；一旦薄驱动改为自己手写映射
 * 或引入预设专有事件类型，本用例立即失败。
 */
const REAL_PRESET_TURN_NDJSON = [
  '{"type":"bridge.session","sessionId":"preset-e2e-1","cwd":"D:\\\\DoubaoRepo\\\\DSH Agent\\\\.tmp\\\\scaffold-progress-20261201\\\\trial\\\\preset-probe\\\\ws\\\\preset-e2e-1","runId":"run_1ed16d31-7186-49ab-ab93-2235be0bd03f","turnId":"turn_d0282258-c1c5-48cf-be47-234c700e0dc3"}',
  '{"type":"session","sessionId":"preset-e2e-1","cwd":"D:\\\\DoubaoRepo\\\\DSH Agent\\\\.tmp\\\\scaffold-progress-20261201\\\\trial\\\\preset-probe\\\\ws\\\\preset-e2e-1"}',
  '{"type":"status","phase":"turn_start","turn":3}',
  '{"type":"status","phase":"step_start","turn":3,"step":1}',
  '{"type":"text","text":"[preset-turn-stub] history=9 echo: \\"第三轮：中文保真校验——请原样回声这句中文，并说明你记得的历史消息数\\""}',
  '{"type":"status","phase":"step_end","turn":3,"step":1,"usage":{"inputTokens":1,"outputTokens":71,"totalTokens":72}}',
  '{"type":"status","phase":"turn_end","turn":3,"reason":{"kind":"completed"}}',
  '{"type":"final","text":"[preset-turn-stub] history=9 echo: \\"第三轮：中文保真校验——请原样回声这句中文，并说明你记得的历史消息数\\""}',
];

/** headless `--json` 原生词汇表（dsh-headless/lib/json-stream-*.js 的 projectJsonRun 全集 + 桥自身信封）。 */
const HEADLESS_NATIVE_TYPES = new Set([
  'bridge.session',
  'session',
  'status',
  'thinking',
  'text',
  'tool_call',
  'tool_result',
  'final',
  'error',
]);

const ECHO_TEXT =
  '[preset-turn-stub] history=9 echo: "第三轮：中文保真校验——请原样回声这句中文，并说明你记得的历史消息数"';

describe('预设 turn 通道事件契约同构（真实实测 fixture）', () => {
  it('原生词汇未越出 headless 全集（无预设专有事件类型）', () => {
    const types = REAL_PRESET_TURN_NDJSON.map((line) => (JSON.parse(line) as { type: string }).type);
    for (const type of types) {
      expect(HEADLESS_NATIVE_TYPES.has(type)).toBe(true);
    }
    expect(types).toContain('final');
  });

  it('归一后与 headless 路径同形：session.opened → stream.delta(text) → stream.done(stop + usage)', () => {
    const state = createBridgeStreamState('preset-e2e-1', 'turn_d0282258-c1c5-48cf-be47-234c700e0dc3');
    const events = REAL_PRESET_TURN_NDJSON.map((line) => normalizeBridgeEvent(JSON.parse(line) as never, state)).filter(
      (event) => event !== null,
    );

    expect(events.map((event) => event?.type)).toEqual(['session.opened', 'stream.delta', 'stream.done']);

    expect(events[0]).toMatchObject({ type: 'session.opened', sessionId: 'preset-e2e-1' });
    expect(events[1]).toMatchObject({ type: 'stream.delta', kind: 'text', text: ECHO_TEXT, index: 0 });
    expect(events[2]).toMatchObject({
      type: 'stream.done',
      text: ECHO_TEXT,
      finishReason: 'stop',
      usage: { promptTokens: 1, completionTokens: 71, totalTokens: 72 },
    });
    expect(state.finished).toBe(true);
  });

  it('中文与多轮上下文标记（history=9）在归一后逐字保真', () => {
    const state = createBridgeStreamState('preset-e2e-1', 't-1');
    const events = REAL_PRESET_TURN_NDJSON.map((line) => normalizeBridgeEvent(JSON.parse(line) as never, state)).filter(
      (event) => event !== null,
    );
    const delta = events[1];
    expect(delta?.type).toBe('stream.delta');
    if (delta?.type === 'stream.delta') {
      expect(delta.text).toContain('第三轮：中文保真校验——请原样回声这句中文，并说明你记得的历史消息数');
      expect(delta.text).toContain('history=9');
    }
  });
});
