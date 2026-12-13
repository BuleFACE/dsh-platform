/**
 * 测试替身：假宿主 ctx / 假视图来源 / 假日志出口 / 假 timer。
 *
 * 单测**不连真库、不连真端点**（判据 1 明确要求纯函数化）：所有 I/O 都从 `apply()` 的
 * 第三参数 `deps` 注入。
 */

import type { FourlibViewSource, Timers, ViewResult } from '../src/source.js';
import type { FourlibView } from '../src/types.js';
import type { Logger, DegradeFields } from '../src/log.js';

/** 宿主注册用的 context 条目（形状对齐 `ctx.systemPrompt.context({name,order,text})`）。 */
export interface CapturedEntry {
  name: string;
  order?: number;
  text: (context?: unknown) => string;
}

/** 假宿主：记录 context 条目与钩子。 */
export interface FakeHost {
  systemPrompt: { context: (entry: CapturedEntry) => unknown };
  on: (event: string, handler: HookHandler) => unknown;
}

export type HookHandler = (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>;

export interface FakeContextSet {
  host: FakeHost;
  entries: CapturedEntry[];
  handlers: Record<string, HookHandler[]>;
}

export function makeHost(): FakeContextSet {
  const entries: CapturedEntry[] = [];
  const handlers: Record<string, HookHandler[]> = {};
  const host: FakeHost = {
    systemPrompt: {
      context: (entry) => {
        entries.push(entry);
        return () => {};
      },
    },
    on: (event, handler) => {
      (handlers[event] ??= []).push(handler);
      return () => {};
    },
  };
  return { host, entries, handlers };
}

/** waterfall 下游：返回固定 decision。 */
export function makeNext(decision: unknown = { kind: 'enter' }): () => Promise<unknown> {
  return async () => decision;
}

/** 假视图来源：按序列依次返回给定结果，并记录调用次数。 */
export interface ScriptedSource extends FourlibViewSource {
  calls: number;
}

export function scriptedSource(results: readonly ViewResult[]): ScriptedSource {
  const source: ScriptedSource = {
    calls: 0,
    async load() {
      const index = Math.min(source.calls, results.length - 1);
      source.calls += 1;
      const result = results[index];
      if (result === undefined) throw new Error('scriptedSource: 结果序列为空');
      return result;
    },
  };
  return source;
}

/** 假日志：把降级记录收进数组，便于断言"失败有记录"。 */
export interface CapturingLogger extends Logger {
  records: DegradeFields[];
}

export function capturingLogger(): CapturingLogger {
  const records: DegradeFields[] = [];
  return {
    records,
    degrade(fields) {
      records.push(fields);
    },
  };
}

/** 假 timer：不排真定时，只把你给的 handler 记住，测试手动触发。 */
export interface ManualTimers extends Timers {
  fire(): void;
  pending(): number;
}

export function manualTimers(): ManualTimers {
  const pending = new Map<unknown, () => void>();
  let id = 0;
  return {
    setTimeout(handler) {
      id += 1;
      pending.set(id, handler);
      return id;
    },
    clearTimeout(handle) {
      pending.delete(handle);
    },
    fire() {
      const handlers = [...pending.values()];
      pending.clear();
      for (const handler of handlers) handler();
    },
    pending() {
      return pending.size;
    },
  };
}

/** 固定视图（判据 1 的输入）。 */
export function sampleView(overrides: Partial<FourlibView> = {}): FourlibView {
  return {
    memory: [{ key: 'mem-1', value: '用户偏好清单化输出' }],
    knowledge: [{ key: 'kb-1', value: '发票抬头修改流程见帮助中心', status: 'unique', scopes: ['platform'] }],
    rules: [{ key: 'rule-1', value: '先给结论，再给依据', status: 'unique', scopes: ['platform'] }],
    params: [{ key: 'param-1', value: 'zh-CN' }],
    conflicts: [],
    ...overrides,
  };
}
