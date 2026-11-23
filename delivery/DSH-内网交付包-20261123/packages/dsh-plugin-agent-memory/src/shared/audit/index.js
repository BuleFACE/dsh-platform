/**
 * 可观测与审计（设计 §9）。
 *
 * - 决策记录：`<auditPath>/<sessionId>.jsonl`，字段见 §9.1；
 * - 指标：`<metricsPath>/<sessionId>.jsonl`；
 * - 脱敏：query 只记哈希 + 长度；候选正文落审计前截断 500 字；掩码凭据 / 内网地址 / 绝对路径；
 * - 审计写盘失败只告警到 stderr，绝不反向中止主 turn。
 */
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { stderr } from "node:process";

const MAX_AUDIT_TEXT = 500;
const SECRET_PATTERNS = [
  /\b(?:api[_-]?key|token|secret|password|passwd)\s*[:=]\s*\S+/gi,
  /\b(?:Bearer|Token)\s+[A-Za-z0-9._-]+/g,
  /\b(?:10|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.\d{1,3}\.\d{1,3}(?::\d{1,5})?/g,
  /(?:[A-Za-z]:\\|\/(?:usr|etc|home|root|opt|var)\/)[^\s"']+/g,
];

/** 文本短哈希（不落正文）。 */
export function hashText(text) {
  if (!text) return null;
  return createHash("sha256").update(String(text)).digest("hex").slice(0, 16);
}

/** 截断审计正文（§9.4，500 字）。 */
export function truncateText(text, max = MAX_AUDIT_TEXT) {
  const str = String(text ?? "");
  return str.length > max ? `${str.slice(0, max)}…` : str;
}

/** 掩码凭据 / 内网地址 / 绝对路径。 */
export function maskSecrets(text) {
  let out = String(text ?? "");
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, "[REDACTED]");
  }
  return out;
}

function safeAppend(filePath, line) {
  try {
    mkdirSync(join(filePath, ".."), { recursive: true });
    appendFileSync(filePath, line + "\n", "utf8");
  } catch (err) {
    stderr.write(`[memory-plugin] audit write failed: ${String(err)}\n`);
  }
}

/**
 * @param {object} io
 * @param {string} io.auditPath
 * @param {string} io.metricsPath
 * @param {string|null} [io.sessionId]
 * @param {() => number} [io.clock]
 */
export function createAudit({ auditPath, metricsPath, sessionId = null, clock = Date.now }) {
  const sid = sessionId || "anonymous";

  /** 写一条决策记录（§9.1 字段）。 */
  function record(entry) {
    const line = JSON.stringify({
      ts: new Date(clock()).toISOString(),
      sessionId: sid,
      turn: entry.turn ?? null,
      stage: entry.stage ?? null,
      event: entry.event ?? null,
      status: entry.status ?? null,
      queryHash: entry.queryHash ?? null,
      scopeLevels: entry.scopeLevels ?? [],
      switchUsed: entry.switchUsed ?? {},
      candidatesIn: entry.candidatesIn ?? 0,
      kept: entry.kept ?? 0,
      dropped: entry.dropped ?? 0,
      dedupDrop: entry.dedupDrop ?? 0,
      decayDrop: entry.decayDrop ?? 0,
      thresholdDrop: entry.thresholdDrop ?? 0,
      budgetDrop: entry.budgetDrop ?? 0,
      injectedTokens: entry.injectedTokens ?? 0,
      latencyMs: entry.latencyMs ?? null,
      degrade: entry.degrade ?? null,
      metrics: entry.metrics ?? {},
      error: entry.error ?? null,
    });
    safeAppend(join(auditPath, `${sid}.jsonl`), maskSecrets(line));
  }

  /** 写一条指标样本（§9.2）。 */
  function metric(name, value, tags = {}) {
    const line = JSON.stringify({
      ts: new Date(clock()).toISOString(),
      sessionId: sid,
      name,
      value,
      tags,
    });
    safeAppend(join(metricsPath, `${sid}.jsonl`), maskSecrets(line));
  }

  /** 失败样本沉淀：评分明细 / 未达标原因 / 脱敏候选（§5.6）。 */
  function depositDraft(stage, payload) {
    record({
      stage,
      event: "draft",
      degrade: payload.degrade ?? null,
      metrics: { kind: payload.kind ?? "rejected" },
      error: payload.error ?? null,
      candidates: (payload.candidates ?? []).map((c) => ({
        content: truncateText(c.content),
        category: c.category ?? null,
        confidence: c.confidence ?? null,
        scores: c.scores ?? null,
        total: c.total ?? null,
        reasons: c.reasons ?? null,
      })),
    });
  }

  return { record, metric, depositDraft, sessionId: sid, hashText, truncateText, maskSecrets };
}

/** 队列/死信文件读写辅助（memory-port 复用，纯 fs 封装）。 */
export function readJsonFile(fs, filePath, fallback) {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

export function writeJsonFile(fs, filePath, data) {
  mkdirSync(join(filePath, ".."), { recursive: true });
  writeFileSync(filePath, JSON.stringify(data, null, 2), "utf8");
}
