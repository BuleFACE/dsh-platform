import { describe, expect, it } from "vitest";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { apply } from "../src/index.js";
import { makeCtx, makeAgent, abortSignal } from "./helpers.js";

const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

function patchFor(dir) {
  return {
    configDir: dir,
    scopeCarrier: { path: "scope.json" },
    prompts: { dir: join(pkgRoot, "prompts"), version: "" },
    observability: { auditPath: join(dir, "audit"), metricsPath: join(dir, "metrics") },
    write: { queuePath: join(dir, "queue") },
  };
}

describe("TC-11 注入主路由：systemPrompt.context 动态投影，不追加会话历史（D8）", () => {
  it("apply 期一次性注册 context；text 为函数，hook 装配后闭包文本可被宿主读取", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mem-inject-"));
    writeFileSync(join(dir, "scope.json"), JSON.stringify({ scopes: [{ level: "user", userId: "u1" }] }));

    const ctx = makeCtx();
    const contextCalls = [];
    ctx.systemPrompt.context = (entry) => {
      contextCalls.push(entry);
      return () => {};
    };
    const appended = [];
    const agent = makeAgent({
      session: {
        deriveMessages: () => [{ role: "user", source: { kind: "user" }, text: "我的偏好是什么" }],
        append: (msg) => appended.push(msg),
      },
    });
    ctx.tools.execute = async () => ({
      isError: false,
      value: [{ id: "m1", content: "偏好清单化输出", category: "preference", tags: [] }],
    });

    apply(ctx, patchFor(dir));

    // 注册期只调用一次 context；text 必须是函数（宿主组装期动态求值）。
    expect(contextCalls).toHaveLength(1);
    expect(contextCalls[0].name).toBe("agent-memory");
    expect(contextCalls[0].order).toBe(100);
    expect(typeof contextCalls[0].text).toBe("function");

    const handler = ctx.handlers["agent/pre-step"][0];
    await handler(
      { agent, messages: [{ role: "user", source: { kind: "user" }, text: "我的偏好是什么" }], turn: 1, step: 1, signal: abortSignal() },
      async () => ({ kind: "enter" }),
    );

    // 宿主在组装期调用 text 函数，读到本轮装配好的上下文。
    const rendered = contextCalls[0].text();
    expect(rendered).toContain("<memory_context>");
    expect(rendered).toContain("偏好清单化输出");
    expect(appended).toEqual([]);
  });

  it("主路由不可用降级 agent.inject 兜底；apply 与 hook 均不抛异常，不中止 turn", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mem-inject-fb-"));
    writeFileSync(join(dir, "scope.json"), JSON.stringify({ scopes: [{ level: "user", userId: "u1" }] }));

    const ctx = makeCtx();
    // context 注册抛错：模拟宿主未提供/服务异常。
    ctx.systemPrompt.context = () => {
      throw new Error("systemPrompt unavailable");
    };
    const injected = [];
    const agent = makeAgent({ inject: (msg) => injected.push(msg) });
    ctx.tools.execute = async () => ({
      isError: false,
      value: [{ id: "m1", content: "偏好清单化输出", category: "preference", tags: [] }],
    });

    expect(() => apply(ctx, patchFor(dir))).not.toThrow();

    const handler = ctx.handlers["agent/pre-step"][0];
    const decision = await handler(
      { agent, messages: [{ role: "user", source: { kind: "user" }, text: "我的偏好是什么" }], turn: 1, step: 1, signal: abortSignal() },
      async () => ({ kind: "enter" }),
    );

    expect(decision.kind).toBe("enter");
    expect(injected).toHaveLength(1);
    expect(injected[0].content[0].text).toContain("偏好清单化输出");
  });

  it("兜底通路再抛异常被吞掉，turn 仍放行", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mem-inject-err-"));
    writeFileSync(join(dir, "scope.json"), JSON.stringify({ scopes: [{ level: "user", userId: "u1" }] }));

    const ctx = makeCtx();
    ctx.systemPrompt.context = () => {
      throw new Error("systemPrompt unavailable");
    };
    const agent = makeAgent({
      inject: () => {
        throw new Error("agent.inject exploded");
      },
    });
    ctx.tools.execute = async () => ({
      isError: false,
      value: [{ id: "m1", content: "偏好清单化输出", category: "preference", tags: [] }],
    });

    apply(ctx, patchFor(dir));
    const handler = ctx.handlers["agent/pre-step"][0];
    const decision = await handler(
      { agent, messages: [{ role: "user", source: { kind: "user" }, text: "我的偏好是什么" }], turn: 1, step: 1, signal: abortSignal() },
      async () => ({ kind: "enter" }),
    );
    expect(decision.kind).toBe("enter");
  });
});
