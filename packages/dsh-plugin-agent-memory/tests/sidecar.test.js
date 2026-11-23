import { describe, expect, it } from "vitest";
import { writeFileSync, mkdtempSync, readFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, readSidecarYaml } from "../src/shared/config/index.js";
import { createMemoryPort } from "../src/shared/memory-port/index.js";
import { makeRuntimeConfig, makeAgent, makeCtx } from "./helpers.js";

describe("TC-04 侧车每轮重读，改完下一轮生效（不缓存旧值）", () => {
  it("overlay 文件变更后再次读取即生效", () => {
    const dir = mkdtempSync(join(tmpdir(), "mem-sidecar-"));
    const overlayPath = join(dir, "plugin.yaml");
    writeFileSync(overlayPath, "write:\n  maxPerTurn: 2\n", "utf8");

    const fs = { readFileSync, statSync };
    const first = readSidecarYaml({ fs, filePath: overlayPath });
    expect(first.data.write.maxPerTurn).toBe(2);

    writeFileSync(overlayPath, "write:\n  maxPerTurn: 7\n", "utf8");
    const second = readSidecarYaml({ fs, filePath: overlayPath });
    expect(second.data.write.maxPerTurn).toBe(7);
  });

  it("patch ＞ overlay ＞ base 深合并优先级", () => {
    const cfg = loadConfig(
      { memory: { transport: "queue" } },
      {
        base: { recall: { topK: { memory: 6 } } },
        overlay: { write: { minConfidence: 0.7 } },
      },
    );
    expect(cfg.memory.transport).toBe("queue");
    expect(cfg.recall.topK.memory).toBe(6);
    expect(cfg.write.minConfidence).toBe(0.7);
  });
});

describe("TC-12 跨轮状态不依赖内存：队列落盘，新进程实例可读取补写", () => {
  it("首轮入队候选写入磁盘；新实例 flushQueue 补写成功", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mem-sidecar-"));
    const config = makeRuntimeConfig(dir);
    const ctx1 = makeCtx();
    const port1 = createMemoryPort({ ctx: ctx1, config, sessionId: "s-9" });
    await port1.write({ scope: { level: "user", userId: "u1" }, content: "跨轮候选", category: "fact" }, null);

    // 模拟新进程：全新端口实例，不持有 port1 闭包状态
    const ctx2 = makeCtx();
    const port2 = createMemoryPort({ ctx: ctx2, config, sessionId: "s-9" });
    const summary = await port2.flushQueue(makeAgent());
    expect(summary.committed).toBe(1);

    // D7：活动队列（排除 committed/ 与 dead/）无残留 json。
    const active = [];
    for (const part of readdirSync(join(dir, "queue"))) {
      if (part === "committed" || part === "dead") continue;
      active.push(...readdirSync(join(dir, "queue", part)));
    }
    expect(active).toEqual([]);
  });
});
