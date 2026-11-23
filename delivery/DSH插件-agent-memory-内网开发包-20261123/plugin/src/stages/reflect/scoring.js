/**
 * reflect 评分加权与收敛判定纯函数（设计 §5.3 / §5.4）。
 * 权重为评分范式公式参数（§5.3 冻结）；阈值/轮次等业务数值全部来自配置，不在本模块固化。
 */

/** 五维权重（§5.3）。 */
export const WEIGHTS = Object.freeze({
  relevance: 0.3,
  generality: 0.25,
  ownership: 0.2,
  concision: 0.15,
  evidence: 0.1,
});

const SCORE_KEYS = Object.keys(WEIGHTS);

/** 加权总分 S = Σ wᵢ·sᵢ，sᵢ ∈ [0,1]。 */
export function weightedTotal(scores) {
  let total = 0;
  for (const key of SCORE_KEYS) {
    const value = Number(scores?.[key]);
    if (Number.isNaN(value)) return 0;
    total += WEIGHTS[key] * Math.min(1, Math.max(0, value));
  }
  return Math.min(1, total);
}

/** 收敛判定：S ≥ convergeScore（§5.4）。 */
export function isConverged(total, convergeScore) {
  return total >= convergeScore;
}

/**
 * 候选准入门槛（§5.5 / §9 写入限流）。
 * @returns {{allowed:boolean, reason:string|null}}
 */
export function gateCandidate(candidate, config) {
  if (typeof candidate.content !== "string" || !candidate.content.trim()) {
    return { allowed: false, reason: "empty_content" };
  }
  if (typeof candidate.confidence !== "number" || candidate.confidence < config.write.minConfidence) {
    return { allowed: false, reason: "below_min_confidence" };
  }
  if (candidate.category === "temp") {
    return { allowed: false, reason: "temp_not_durable" };
  }
  return { allowed: true, reason: null };
}

/** 解析裁判五维打分；非法维度回退 0，总分重算。 */
export function normalizeScores(rawScores) {
  const scores = {};
  for (const key of SCORE_KEYS) {
    const value = Number(rawScores?.[key]);
    scores[key] = Number.isNaN(value) ? 0 : Math.min(1, Math.max(0, value));
  }
  return scores;
}
