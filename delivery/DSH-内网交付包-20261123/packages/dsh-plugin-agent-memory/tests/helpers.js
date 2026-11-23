/** 测试共用 mock 与临时目录辅助。 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function abortSignal() {
  return new AbortController().signal;
}

export function makeAgent(overrides = {}) {
  return {
    id: "agent-test-1",
    disposed: null,
    session: { deriveMessages: () => [] },
    inject: () => {},
    ...overrides,
  };
}

export function makeCtx(overrides = {}) {
  const handlers = {};
  const ctx = {
    handlers,
    on(event, handler) {
      (handlers[event] ??= []).push(handler);
    },
    llm: {
      registerAdapter() {},
      prepareCall: async () => ({ config: {}, stream: async function* () {} }),
    },
    tools: { execute: async () => ({ isError: false, value: [] }), get: () => undefined },
    systemPrompt: { section: () => {}, context: () => () => {} },
    ...overrides,
  };
  return ctx;
}

export function makeTmpDir() {
  return mkdtempSync(join(tmpdir(), "mem-plugin-test-"));
}

/** 构造一份绕过 schema 直填的最小运行配置（单元测试用）。 */
export function makeRuntimeConfig(paths) {
  return {
    write: {
      queuePath: join(paths, "queue"),
      rateLimit: { perSpacePerMinute: 10 },
      deferUntilNextPrestep: true,
      minConfidence: 0.5,
      maxPerTurn: 3,
    },
    memory: { transport: "auto", toolTimeoutMs: 1500, endpoint: "" },
    recall: { timeoutMs: { memory: 800 }, dedup: { jaccard: 0.85 } },
    observability: { auditPath: join(paths, "audit"), metricsPath: join(paths, "metrics") },
  };
}
