import { describe, expect, it } from "vitest";
import {
  selectSwitches,
  thresholdFilter,
  normalizeScores,
  dedupe,
  applyDecay,
  budgetTrim,
  assembleBlocks,
  extractQuery,
} from "../src/stages/prestep/pipeline.js";
import { jaccard, bigramSet } from "../src/shared/types.js";

const BUDGET = {
  totalTokens: 5000,
  memoryTokens: 1200,
  knowledgeTokens: 1500,
  rulesTokens: 1500,
  paramsTokens: 640,
};

describe("TC-06 预算裁剪：4840 算术与取舍顺序", () => {
  it("记忆库超配额按 200 字/条 × 1200 token 裁剪，超出整条丢弃", () => {
    const candidates = Array.from({ length: 7 }, (_, i) => ({
      id: `m${i}`,
      lib: "memory",
      scopeLevel: "user",
      content: "字".repeat(200),
      score: 0.9 - i * 0.01,
      createdAt: new Date().toISOString(),
      key: `m${i}`,
    }));
    const result = budgetTrim(candidates, BUDGET);
    const memoryKept = result.kept.filter((c) => c.lib === "memory");
    expect(memoryKept.length).toBe(6);
    expect(result.budgetDrop).toBe(1);
  });

  it("取舍顺序：记忆先于知识/参数/规则被裁", () => {
    const candidates = [
      { id: "m1", lib: "memory", scopeLevel: "user", content: "记".repeat(200), score: 0.9, key: "m1" },
      { id: "k1", lib: "knowledge", scopeLevel: "project", content: "知".repeat(250), score: 0.9, key: "k1" },
      { id: "p1", lib: "params", scopeLevel: "platform", content: "参".repeat(80), score: 0.9, key: "p1" },
      { id: "r1", lib: "rules", scopeLevel: "platform", content: "规".repeat(300), score: 0.9, key: "r1" },
    ];
    const result = budgetTrim(candidates, BUDGET);
    const keptIds = result.kept.map((c) => c.id).sort();
    expect(keptIds).toEqual(["k1", "m1", "p1", "r1"]);
  });

  it("单条超长先截断并标 truncated", () => {
    const candidates = [
      { id: "m1", lib: "memory", scopeLevel: "user", content: "记".repeat(400), score: 0.9, key: "m1" },
    ];
    const result = budgetTrim(candidates, BUDGET);
    expect(result.kept[0].truncated).toBe(true);
    expect(result.kept[0].content.length).toBe(200);
  });
});

describe("TC-07 去重：2-gram Jaccard 0.85 阈值", () => {
  it("近重复对合并为一条", () => {
    const candidates = [
      { id: "a", lib: "memory", scopeLevel: "user", content: "DSH 是一个面向智能体的工作平台", score: 0.9, key: "a" },
      { id: "b", lib: "memory", scopeLevel: "user", content: "DSH 是一个面向智能体的工作平台。", score: 0.8, key: "b" },
    ];
    const { kept, dedupDrop } = dedupe(candidates, 0.85);
    expect(kept.length).toBe(1);
    expect(dedupDrop).toBe(1);
  });

  it("低相关度两条不误合并（反例 0.35 以下保留）", () => {
    const a = "今天下午天气晴朗适合出门散步";
    const b = "量子拓扑纠错码抑制退相干噪声";
    expect(jaccard(bigramSet(a), bigramSet(b))).toBeLessThan(0.35);
    const candidates = [
      { id: "a", lib: "memory", scopeLevel: "user", content: a, score: 0.9, key: "a" },
      { id: "b", lib: "memory", scopeLevel: "user", content: b, score: 0.8, key: "b" },
    ];
    const { kept } = dedupe(candidates, 0.85);
    expect(kept.length).toBe(2);
  });

  it("库内同 key 取最新", () => {
    const candidates = [
      { id: "x", lib: "memory", scopeLevel: "user", content: "旧条目", score: 0.5, createdAt: "2026-11-01T00:00:00Z", key: "k1" },
      { id: "y", lib: "memory", scopeLevel: "user", content: "新条目", score: 0.6, createdAt: "2026-11-22T00:00:00Z", key: "k1" },
    ];
    const { kept } = dedupe(candidates, 0.85);
    expect(kept).toHaveLength(1);
    expect(kept[0].content).toBe("新条目");
  });
});

describe("管线其它纯函数", () => {
  it("门槛：未标定模式不做数值拦截，按顺序截取", () => {
    const candidates = [
      { id: "a", lib: "memory", score: 0.1 },
      { id: "b", lib: "memory", score: 0.9 },
    ];
    const { kept, thresholdDrop } = thresholdFilter(candidates, { memory: 0.3 });
    expect(kept).toHaveLength(2);
    expect(thresholdDrop).toBe(0);
  });

  it("归一化：库内 min-max 映射到 [0,1]", () => {
    const candidates = [
      { id: "a", lib: "memory", score: 10 },
      { id: "b", lib: "memory", score: 20 },
    ];
    normalizeScores(candidates);
    expect(candidates[0].normalizedScore).toBe(0);
    expect(candidates[1].normalizedScore).toBe(1);
  });

  it("衰减：w = 0.5^(age/halfLife)，任务结论超 14 天丢弃", () => {
    const now = Date.now();
    const old = new Date(now - 20 * 86_400_000).toISOString();
    const candidates = [
      { id: "t", lib: "memory", category: "task_conclusion", content: "旧结论", createdAt: old, score: 0.8 },
      { id: "f", lib: "memory", category: "fact", content: "事实", createdAt: old, score: 0.8 },
    ];
    const { kept, decayDrop } = applyDecay(candidates, { fact: 90, task_conclusion: 7 }, now);
    expect(decayDrop).toBe(1);
    expect(kept.map((c) => c.id)).toEqual(["f"]);
  });

  it("装配：四段包裹 + provenance 前缀，空库不输出空标签", () => {
    const blocks = assembleBlocks([
      { lib: "memory", scopeLevel: "user", id: "m1", createdAt: "2026-11-22", relevance: 0.8, content: "记忆条目" },
    ]);
    expect(blocks[0]).toContain("<memory_context>");
    expect(blocks[0]).toContain("[memory][user][m1]");
    expect(blocks.join("\n")).not.toContain("<knowledge_context>");
  });

  it("信号开关：寒暄关记忆/知识；新任务全开", () => {
    const greeting = selectSwitches({ query: "你好", historyTurns: 0, configured: {} });
    expect(greeting.memory).toBe(false);
    expect(greeting.knowledge).toBe(false);
    const fresh = selectSwitches({ query: "部署一下新环境", historyTurns: 0, configured: {} });
    expect(fresh.memory).toBe(true);
    expect(fresh.knowledge).toBe(true);
  });

  it("query 取最后一条 user 消息，排除非 user 来源", () => {
    const messages = [
      { role: "assistant", content: [{ type: "text", text: "回复" }] },
      { role: "user", source: { kind: "system" }, text: "系统注记" },
      { role: "user", source: { kind: "user" }, text: "真正的问题" },
    ];
    expect(extractQuery(messages, null).query).toBe("真正的问题");
  });
});
