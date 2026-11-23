import { describe, expect, it } from "vitest";
import { weightedTotal, isConverged, gateCandidate, normalizeScores, WEIGHTS } from "../src/stages/reflect/scoring.js";

const CONFIG = { write: { minConfidence: 0.5, maxPerTurn: 3 } };

describe("TC-08 评分加权与收敛判定", () => {
  it("权重之和为 1", () => {
    expect(Object.values(WEIGHTS).reduce((a, b) => a + b, 0)).toBeCloseTo(1, 10);
  });

  it("加权总分按 §5.3 权重计算", () => {
    const total = weightedTotal({ relevance: 1, generality: 1, ownership: 1, concision: 1, evidence: 1 });
    expect(total).toBeCloseTo(1, 10);
    const half = weightedTotal({ relevance: 0.5, generality: 0.5, ownership: 0.5, concision: 0.5, evidence: 0.5 });
    expect(half).toBeCloseTo(0.5, 10);
  });

  it("收敛阈值判定", () => {
    expect(isConverged(0.82, 0.8)).toBe(true);
    expect(isConverged(0.79, 0.8)).toBe(false);
  });

  it("非法维度回退 0 并裁剪到 [0,1]", () => {
    const scores = normalizeScores({ relevance: 2, generality: -1, ownership: "x" });
    expect(scores.relevance).toBe(1);
    expect(scores.generality).toBe(0);
    expect(scores.ownership).toBe(0);
  });
});

describe("TC-09 准入门槛与分类限流", () => {
  it("低置信度不写 Space", () => {
    expect(gateCandidate({ content: "x", confidence: 0.4 }, CONFIG).allowed).toBe(false);
  });

  it("temp 类不写长期记忆", () => {
    const gate = gateCandidate({ content: "x", confidence: 0.9, category: "temp" }, CONFIG);
    expect(gate.allowed).toBe(false);
    expect(gate.reason).toBe("temp_not_durable");
  });

  it("合法候选通过门槛", () => {
    const gate = gateCandidate({ content: "x", confidence: 0.8, category: "fact" }, CONFIG);
    expect(gate.allowed).toBe(true);
  });

  it("空内容拒绝", () => {
    expect(gateCandidate({ content: "  ", confidence: 0.9 }, CONFIG).allowed).toBe(false);
  });
});
