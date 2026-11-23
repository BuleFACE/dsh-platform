import { describe, expect, it } from "vitest";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apply } from "../src/index.js";
import { makeCtx, makeAgent, abortSignal } from "./helpers.js";

const QUERY = { role: "user", source: { kind: "user" }, text: "帮我查一下之前的部署记录" };

describe("D6 侧车层：每轮重读配置后复查 enabled / 阶段开关", () => {
  it("prestep：overlay 关闭后下一轮钩子立即放行，不再触达检索通路", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mem-switch-"));
    writeFileSync(join(dir, "scope.json"), JSON.stringify({ scopes: [{ level: "platform" }] }));

    const ctx = makeCtx();
    const toolCalls = [];
    ctx.tools.execute = async (input) => {
      toolCalls.push(input);
      return { isError: false, value: [] };
    };
    apply(ctx, {
      configDir: dir,
      observability: { auditPath: join(dir, "audit"), metricsPath: join(dir, "metrics") },
    });

    const handler = ctx.handlers["agent/pre-step"][0];
    await handler({ agent: makeAgent(), messages: [QUERY], turn: 1, step: 1, signal: abortSignal() }, async () => ({ kind: "enter" }));
    expect(toolCalls.length).toBeGreaterThan(0);

    // 侧车 overlay 关闭 prestep；下一轮进程重读即生效（注册期之外的关闭同样生效）。
    writeFileSync(join(dir, "plugin.yaml"), "stages:\n  prestep:\n    enabled: false\n", "utf8");
    toolCalls.length = 0;
    await handler({ agent: makeAgent(), messages: [QUERY], turn: 2, step: 1, signal: abortSignal() }, async () => ({ kind: "enter" }));
    expect(toolCalls).toHaveLength(0);
  });

  it("reflect：overlay 关闭后下一轮不再调用 LLM / 写入通路", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mem-switch-"));
    writeFileSync(join(dir, "scope.json"), JSON.stringify({ scopes: [{ level: "user", userId: "u1" }] }));

    const ctx = makeCtx();
    const llmCalls = [];
    ctx.llm.prepareCall = async () => {
      llmCalls.push(1);
      return { config: {}, stream: async function* () {} };
    };
    const toolCalls = [];
    ctx.tools.execute = async (input) => {
      toolCalls.push(input);
      return { isError: false, value: [] };
    };
    apply(ctx, {
      configDir: dir,
      observability: { auditPath: join(dir, "audit"), metricsPath: join(dir, "metrics") },
    });

    const agent = makeAgent({
      route: { provider: "p", model: "m" },
      session: {
        deriveMessages: () => [
          { role: "user", text: "随便聊聊" },
          { role: "assistant", text: "回复内容。" },
        ],
      },
    });
    const handler = ctx.handlers["agent/turn-stopping"][0];
    await handler({ agent, turn: 1, step: 1, signal: abortSignal() });
    expect(llmCalls.length).toBeGreaterThan(0);

    writeFileSync(join(dir, "plugin.yaml"), "stages:\n  reflect:\n    enabled: false\n", "utf8");
    llmCalls.length = 0;
    toolCalls.length = 0;
    await handler({ agent, turn: 2, step: 1, signal: abortSignal() });
    expect(llmCalls).toHaveLength(0);
    expect(toolCalls).toHaveLength(0);
  });
});
