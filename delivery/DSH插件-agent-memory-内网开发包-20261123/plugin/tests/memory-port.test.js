import { describe, expect, it } from "vitest";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryPort } from "../src/shared/memory-port/index.js";
import { makeRuntimeConfig, makeAgent, makeCtx } from "./helpers.js";

function makePort(configOverrides = {}) {
  const paths = mkdtempSync(join(tmpdir(), "mem-port-"));
  const config = makeRuntimeConfig(paths);
  Object.assign(config.memory, configOverrides.memory ?? {});
  Object.assign(config.write, configOverrides.write ?? {});
  const ctx = makeCtx();
  const calls = [];
  ctx.tools.execute = async (input) => {
    calls.push(input);
    return configOverrides.executeResult ?? { isError: false, value: { id: "mem-1", action: "added" } };
  };
  const port = createMemoryPort({ ctx, config, sessionId: "s-1", audit: null });
  return { port, calls, paths, config };
}

describe("TC-15 / TC-22 MemoryPort 通路选择", () => {
  it("auto：有存活 Agent 走 tool 通路，回执 committed", async () => {
    const { port, calls } = makePort();
    const receipt = await port.write(
      { scope: { level: "user", userId: "u1" }, content: "用户偏好简洁回答", category: "fact", confidence: 0.8, tags: ["pref"] },
      makeAgent(),
    );
    expect(receipt.status).toBe("committed");
    expect(calls).toHaveLength(1);
    expect(calls[0].name).toBe("mnemon_remember");
    expect(calls[0].arguments.source).toBe("agent");
    expect(calls[0].arguments.category).toBe("fact");
  });

  it("auto：无存活 Agent 降级 queue，回执 queued，不假 committed", async () => {
    const { port, calls, paths } = makePort();
    const receipt = await port.write(
      { scope: { level: "user", userId: "u1" }, content: "无 agent 候选", category: "fact" },
      null,
    );
    expect(receipt.status).toBe("queued");
    expect(calls).toHaveLength(0);
    // D7：分片目录为持久 scope 键（p-<hash>），不按 sessionId 命名。
    const queueEntries = readdirSync(join(paths, "queue"));
    expect(queueEntries.some((e) => e.startsWith("p-"))).toBe(true);
    expect(queueEntries).not.toContain("s-1");
  });

  it("queue 强制通路不触达工具", async () => {
    const { port, calls } = makePort({ memory: { transport: "queue" } });
    const receipt = await port.write(
      { scope: { level: "platform" }, content: "只入队" },
      makeAgent(),
    );
    expect(receipt.status).toBe("queued");
    expect(calls).toHaveLength(0);
  });
});

describe("TC-16 View 拒绝 / 子代理未回写归一为降级", () => {
  it("View 未 offer → VIEW_OFFER_MISSING，auto 下降级入队且不抛异常", async () => {
    const { port } = makePort({
      executeResult: { isError: true, error: { message: "Source Route is not offered by the current View: memory-spaces/recall" } },
    });
    const read = await port.read({ scope: { level: "user", userId: "u1" }, query: "q", topK: 3 }, makeAgent());
    expect(read.degrade).toBe("view_offer_missing");
    expect(read.records).toEqual([]);

    const write = await port.write(
      { scope: { level: "user", userId: "u1" }, content: "被拒写入", category: "fact" },
      makeAgent(),
    );
    expect(write.status).toBe("queued");
    expect(write.degradedFrom).toBe("VIEW_OFFER_MISSING");
  });

  it("缺 Agent 硬抛报文归一为 AGENT_MISSING", async () => {
    const { port } = makePort({
      executeResult: { isError: true, error: { message: "Mnemon semantic operations require a live DSH agent" } },
    });
    const read = await port.read({ scope: { level: "user" }, query: "q", topK: 3 }, null);
    expect(read.code).toBe("AGENT_MISSING");
  });

  it("子代理未回写归一为 SUBAGENT_NO_RESULT", async () => {
    const { port } = makePort({
      executeResult: { isError: true, error: { message: "memory subagent completed without recording its result" } },
    });
    const read = await port.read({ scope: { level: "user" }, query: "q", topK: 3 }, makeAgent());
    expect(read.degrade).toBe("subagent_no_result");
  });
});

describe("幂等 / 补写 / 限流", () => {
  it("同幂等键重复入队去重，保留首条", async () => {
    const { port } = makePort();
    const first = await port.write({ scope: { level: "user", userId: "u1" }, content: "重复候选", category: "fact" }, null);
    const second = await port.write({ scope: { level: "user", userId: "u1" }, content: "重复候选", category: "fact" }, null);
    expect(first.status).toBe("queued");
    expect(second.dedup).toBe(true);
  });

  it("下一轮补写成功改 committed", async () => {
    const { port } = makePort();
    await port.write({ scope: { level: "user", userId: "u1" }, content: "待补写", category: "fact" }, null);
    const ok = await port.flushQueue(makeAgent());
    expect(ok.committed).toBe(1);
  });

  it("D7：两个独立进程/turn、不同 sessionId，同一 scope 第二条把第一条补写为 committed", async () => {
    const paths = mkdtempSync(join(tmpdir(), "mem-port-"));
    const config = makeRuntimeConfig(paths);

    const ctxA = makeCtx();
    const portA = createMemoryPort({ ctx: ctxA, config, sessionId: "turn-1" });
    await portA.write({ scope: { level: "user", userId: "u1" }, content: "D7 跨轮候选", category: "fact" }, null);

    // 模拟新进程：全新端口实例、新 sessionId，不持有 portA 闭包状态。
    const ctxB = makeCtx();
    const portB = createMemoryPort({ ctx: ctxB, config, sessionId: "turn-2" });
    const summary = await portB.flushQueue(makeAgent());
    expect(summary.committed).toBe(1);

    // 队列分区不得出现 sessionId 目录名。
    const queueEntries = readdirSync(join(paths, "queue"));
    expect(queueEntries).not.toContain("turn-1");
    expect(queueEntries).not.toContain("turn-2");
  });

  it("补写连续失败耗尽重试节奏后入 dead/", async () => {
    const paths = mkdtempSync(join(tmpdir(), "mem-port-"));
    const config = makeRuntimeConfig(paths);
    const failCtx = { tools: { execute: async () => ({ isError: true, error: { message: "runtime-capacity" } }) } };
    let now = 1_000_000;
    const clock = () => now;
    const failPort = createMemoryPort({ ctx: failCtx, config, sessionId: "s-1", clock });
    await failPort.write({ scope: { level: "user", userId: "u1" }, content: "待死信", category: "fact" }, null);

    await failPort.flushQueue(makeAgent()); // attempt 1
    now += 1_001;
    await failPort.flushQueue(makeAgent()); // attempt 2
    now += 5_001;
    await failPort.flushQueue(makeAgent()); // attempt 3 → dead
    const deadRoot = join(paths, "queue", "dead");
    const deadPartition = readdirSync(deadRoot)[0];
    const dead = readdirSync(join(deadRoot, deadPartition));
    expect(dead).toHaveLength(1);
  });

  it("单 Space 超限流 → RATE_LIMITED", async () => {
    const { port } = makePort({ write: { rateLimit: { perSpacePerMinute: 1 } } });
    const first = await port.write({ scope: { level: "user", userId: "u1" }, content: "一", category: "fact" }, makeAgent());
    const second = await port.write({ scope: { level: "user", userId: "u1" }, content: "二", category: "fact" }, makeAgent());
    expect(first.status).toBe("committed");
    expect(second.code).toBe("RATE_LIMITED");
  });
});
