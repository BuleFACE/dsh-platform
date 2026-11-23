/**
 * reflect 反思/沉淀阶段（设计 §5）。
 *
 * 钩子：`agent/turn-stopping`（serial，await；回答之后执行，不影响首 token，§5.8）。
 * 流程：抽取 → 门槛 → 自评 → 修正（≤ maxRounds）→ 收敛提交 / 未达标落 draft。
 * 全链路异常降级：解析失败、LLM 失败、写入失败均不抛出，记审计与指标。
 * 本模块不依赖 prestep 阶段（§2.2 互斥规则）。
 */
import { join } from "node:path";
import { readFileSync, statSync } from "node:fs";
import { setTimeout, clearTimeout } from "node:timers";
import { stderr } from "node:process";
import { loadConfig, readSidecarYaml, resolveSidecarConfig } from "../../shared/config/index.js";
import { loadRegistry, renderTemplate } from "../../shared/prompt-registry/index.js";
import { createAudit } from "../../shared/audit/index.js";
import { createMemoryPort } from "../../shared/memory-port/index.js";
import { parseScopeCarrier, resolvePackagePath, resolveSidecarPath, bigramSet, jaccard } from "../../shared/types.js";
import { WEIGHTS, weightedTotal, isConverged, gateCandidate, normalizeScores } from "./scoring.js";

/**
 * @param {object} ctx DSH 上下文
 * @param {object} deps
 * @param {Record<string,unknown>} deps.patchConfig
 * @param {{packageDir:string}} deps.paths
 * @param {import('node:fs')} [deps.fs]
 */
export function registerReflect(ctx, deps) {
  const fs = deps.fs ?? { readFileSync, statSync };

  function reloadConfig() {
    const basePath = join(deps.paths.packageDir, "config", "base.yaml");
    const base = readSidecarYaml({ fs, filePath: basePath })?.data ?? {};
    // D3：configDir 相对包目录解析，不依赖进程 cwd；优先级 patch ＞ base。
    const rawConfigDir = deps.patchConfig?.configDir ?? base.configDir ?? "./data";
    const configDir = resolvePackagePath(deps.paths.packageDir, rawConfigDir);
    let overlay = {};
    try {
      overlay = readSidecarYaml({ fs, filePath: resolveSidecarPath(configDir, "plugin.yaml") })?.data ?? {};
    } catch {
      overlay = {};
    }
    const merged = loadConfig(deps.patchConfig ?? {}, { base, overlay });
    // D3/D4：侧车路径统一归一；scopeCarrier.path 作为 configDir 子路径只拼一次。
    return resolveSidecarConfig(merged, { packageDir: deps.paths.packageDir });
  }

  ctx.on("agent/turn-stopping", async (payload) => {
    let audit = null;
    try {
      const config = reloadConfig();

      // D6：每轮重读配置后复查总开关与阶段开关；关闭则立即返回（注册期之外的侧车关闭同样生效）。
      if (config.enabled === false || config.stages?.reflect?.enabled === false) {
        return;
      }

      const agent = payload?.agent;
      const sessionId = agent?.id ?? "anonymous";
      audit = createAudit({
        auditPath: config.observability.auditPath,
        metricsPath: config.observability.metricsPath,
        sessionId,
      });

      // D5：provider/model 优先取 reflect 配置；为空按 §5.9 回落主路由；
      // 主路由同样取不到 → 降级跳过本轮 reflect 并记 degrade，绝不把 undefined 传给 adapter。
      const route = resolveMainRoute({ payload, agent, config });
      if (!route) {
        audit.record({ stage: "reflect", event: "skip", degrade: "route_unavailable" });
        audit.metric("degrade", 1, { reason: "route_unavailable" });
        return;
      }

      const history = readHistory(agent);
      const lastAnswer = lastAssistantText(history);
      if (!lastAnswer) {
        audit.record({ stage: "reflect", event: "skip", degrade: "no_answer" });
        return;
      }

      // 载体 scope（只读透传；缺载体不阻断反思主链路，记降级）
      let carrier = null;
      try {
        const carrierText = fs.readFileSync(config.scopeCarrier.path, "utf8");
        carrier = parseScopeCarrier(JSON.parse(carrierText));
      } catch (err) {
        audit.record({ stage: "reflect", event: "scope", degrade: "scope_missing", error: { message: String(err?.message ?? err) } });
      }

      // 提示词注册表加载（§6.2；失败拒绝启用本阶段，fail-open 放行）
      let registry;
      try {
        registry = loadRegistry({ dir: config.prompts.dir, expectedVersion: config.prompts.version, fs });
      } catch (err) {
        audit.record({ stage: "reflect", event: "prompt", degrade: "prompt_invalid", error: { message: String(err?.message ?? err) } });
        audit.metric("degrade", 1, { reason: "prompt_invalid" });
        return;
      }

      const port = createMemoryPort({ ctx, config, sessionId, audit });
      const deadline = new AbortController();
      const deadlineTimer = setTimeout(() => deadline.abort(new Error("reflect total timeout")), config.reflect.totalTimeoutMs);

      try {
        // 既有记忆召回（供 extract 去重比对；失败 fail-open，不阻断反思主链路）
        const scopeForExtract = carrier?.scopes?.[carrier.scopes.length - 1] ?? null;
        let existingText = "（无既有候选）";
        if (scopeForExtract) {
          try {
            const existing = await port.read({ scope: scopeForExtract, query: lastAnswer, topK: config.recall.topK.memory, mode: "basic" }, agent);
            const contents = (existing.records ?? []).map((r) => r.content).filter(Boolean);
            if (contents.length) existingText = contents.map((c) => `- ${c}`).join("\n");
          } catch {
            /* fail-open */
          }
        }

        // 1. 抽取
        const extracted = await extractCandidates(ctx, registry, config, route, existingText, history, deadline.signal, audit);
        audit.metric("extract_count", extracted.length);

        // 2. 准入门槛 + 单轮上限
        const allowed = [];
        for (const candidate of extracted) {
          const gate = gateCandidate(candidate, config);
          if (!gate.allowed) {
            audit.depositDraft("reflect", { kind: "rejected", candidates: [candidate], degrade: gate.reason });
            continue;
          }
          if (allowed.length >= config.write.maxPerTurn) {
            audit.depositDraft("reflect", { kind: "max_per_turn", candidates: [candidate] });
            continue;
          }
          allowed.push(candidate);
        }

        // 3. 自评 → 修正 → 收敛
        const kept = [];
        for (const candidate of allowed) {
          const judged = await judgeCandidate(ctx, registry, config, route, candidate, history, deadline, audit);
          if (!judged.converged) {
            audit.depositDraft("reflect", {
              kind: "rejected",
              candidates: [{ ...candidate, scores: judged.scores, total: judged.total, reasons: judged.reasons }],
            });
            audit.metric("rejected_count", 1, { increment: true });
            continue;
          }
          if (isNearDuplicate(candidate.content, kept, config.recall.dedup.jaccard)) {
            audit.depositDraft("reflect", { kind: "near_dup", candidates: [candidate] });
            continue;
          }
          kept.push(judged);
        }

        // 4. 达标候选写入 Memory Space（temp 已在门槛剔除）
        const scope = carrier?.scopes?.[carrier.scopes.length - 1] ?? null;
        for (const item of kept) {
          const receipt = await port.write(
            {
              scope,
              content: item.content,
              confidence: item.confidence,
              category: item.category,
              entities: item.entities ?? [],
              actor: { kind: "reflect", id: sessionId },
              turn: payload?.turn ?? null,
            },
            agent,
          );
          audit.record({
            stage: "reflect",
            event: "write",
            status: receipt.status,
            clientRequestId: receipt.clientRequestId,
            providerReceipt: receipt.providerReceipt ?? null,
          });
          audit.metric(receipt.status === "committed" ? "write_committed" : receipt.status === "queued" ? "write_queued" : "write_dead", 1);
        }
        audit.metric("converge", kept.length > 0 ? 1 : 0);
      } finally {
        clearTimeout(deadlineTimer);
      }
    } catch (err) {
      // 兜底：任何未捕获异常都不中止本轮（§5.2 失败降级）
      if (audit) {
        audit.record({ stage: "reflect", event: "error", degrade: "internal_error", error: { message: String(err?.message ?? err) } });
      } else {
        stderr.write(`[memory-plugin] reflect fatal: ${String(err?.message ?? err)}\n`);
      }
    }
  });
}

/* -------------------------------------------------------------------------- */
/* 抽取 / 自评 / 修正                                                          */
/* -------------------------------------------------------------------------- */

async function extractCandidates(ctx, registry, config, route, existingText, history, signal, audit) {
  const template = registry.get("reflect-extract");
  const rendered = renderTemplate(template, {
    history: historyText(history),
    turnMeta: `turn=${payloadTurn(history)}`,
    maxCandidates: config.write.maxPerTurn,
    existing: existingText,
  });
  const text = await callLlm(ctx, {
    provider: route.provider,
    model: route.model,
    temperature: config.reflect.extract.temperature,
    maxTokens: config.reflect.extract.maxTokens,
    signal,
    timeoutMs: config.reflect.judge.timeoutMs,
    purpose: "compaction",
    system: rendered,
    messages: [{ role: "user", content: historyText(history) }],
  });
  let parsed;
  try {
    parsed = parseJsonLoose(text);
  } catch (err) {
    audit?.record({ stage: "reflect", event: "extract", degrade: "parse_error", error: { message: String(err?.message ?? err) } });
    return [];
  }
  return Array.isArray(parsed.candidates) ? parsed.candidates : [];
}

async function judgeCandidate(ctx, registry, config, route, candidate, history, deadline, audit) {
  let current = { ...candidate };
  let scores = normalizeScores(null);
  let total = 0;
  let reasons = "";

  for (let round = 0; round <= config.reflect.maxRounds; round += 1) {
    const judgeTemplate = registry.get("reflect-judge");
    const judgePrompt = renderTemplate(judgeTemplate, {
      candidate: current.content,
      history: historyText(history),
    });
    const judgeOut = await callLlm(ctx, {
      provider: route.provider,
      model: route.model,
      temperature: config.reflect.judge.temperature,
      maxTokens: config.reflect.judge.maxTokens,
      signal: deadline.signal,
      timeoutMs: config.reflect.judge.timeoutMs,
      purpose: "compaction",
      system: judgePrompt,
      messages: [{ role: "user", content: candidate.content }],
    });
    let judged;
    try {
      judged = parseJsonLoose(judgeOut);
    } catch (err) {
      audit?.record({ stage: "reflect", event: "judge", degrade: "parse_error", error: { message: String(err?.message ?? err) } });
      return { converged: false, scores, total, reasons: "parse_error" };
    }
    scores = normalizeScores(judged.scores);
    total = weightedTotal(scores);
    reasons = judged.reasons ?? "";

    if (isConverged(total, config.reflect.convergeScore)) {
      return { converged: true, scores, total, reasons, content: current.content, category: current.category, confidence: current.confidence, entities: current.entities };
    }
    if (round === config.reflect.maxRounds) break;

    // 修正轮（reflect-revise）
    const reviseTemplate = registry.get("reflect-revise");
    const reviseText = renderTemplate(reviseTemplate, {
      candidate: current.content,
      feedback: judged.revisionSuggestion ?? reasons,
    });
    const reviseOut = await callLlm(ctx, {
      provider: route.provider,
      model: route.model,
      temperature: config.reflect.judge.temperature,
      maxTokens: config.reflect.judge.maxTokens,
      signal: deadline.signal,
      timeoutMs: config.reflect.judge.timeoutMs,
      purpose: "compaction",
      system: reviseText,
      messages: [{ role: "user", content: current.content }],
    });
    let revised;
    try {
      revised = parseJsonLoose(reviseOut);
    } catch {
      break;
    }
    if (typeof revised.revised === "string" && revised.revised) {
      current = { ...current, content: revised.revised };
    }
  }
  return { converged: false, scores, total, reasons, content: current.content, category: current.category, confidence: current.confidence, entities: current.entities };
}

/* -------------------------------------------------------------------------- */
/* 历史读取 / LLM 调用 / JSON 解析                                             */
/* -------------------------------------------------------------------------- */

function readHistory(agent) {
  try {
    return agent?.session?.deriveMessages?.() ?? [];
  } catch {
    return [];
  }
}

function lastAssistantText(history) {
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const msg = history[i];
    if (msg.role === "assistant") {
      const text = messageText(msg);
      if (text) return text;
    }
  }
  return "";
}

function historyText(history) {
  return history
    .map((m) => `${m.role ?? "?"}: ${messageText(m)}`)
    .slice(-40)
    .join("\n");
}

function messageText(msg) {
  if (typeof msg.text === "string") return msg.text;
  const blocks = Array.isArray(msg.content) ? msg.content : [];
  return blocks
    .filter((b) => b && b.type === "text")
    .map((b) => b.text ?? "")
    .join(" ")
    .trim();
}

function payloadTurn(history) {
  return history.length;
}

/**
 * D5 / §5.9：解析反思调用的 provider/model。
 * 优先 reflect 显式配置；为空回落主路由（钩子 payload → agent 上携带的路由配置）；
 * 任何一端都取不到返回 null，由调用方降级跳过本轮，不向 adapter 传 undefined。
 */
function resolveMainRoute({ payload, agent, config }) {
  const cfg = config.reflect.judge ?? {};
  const mainSources = [
    payload?.route,
    payload?.config,
    payload?.data?.header?.config,
    agent?.route,
    agent?.config,
    agent?.model,
  ];
  const main = mainSources.find((v) => v && (v.provider || v.model)) ?? {};
  const provider = cfg.provider || main.provider;
  const model = cfg.model || main.model;
  if (provider && model) return { provider: String(provider), model: String(model) };
  return null;
}

async function callLlm(ctx, { provider, model, temperature, maxTokens, signal, timeoutMs, purpose, system, messages, stop }) {
  if (!ctx.llm) throw new Error("llm service unavailable");
  // 单次调用截止：与总截止 deadline 并联；父信号中止时联动中止本调用。
  const own = new AbortController();
  const onParentAbort = () => own.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) own.abort(signal.reason);
    else signal.addEventListener("abort", onParentAbort, { once: true });
  }
  const timer = setTimeout(() => own.abort(new Error("llm call timeout")), timeoutMs);
  try {
    const call = await ctx.llm.prepareCall({ provider, model, maxTokens, temperature, stop }, own.signal);
    const stream = call.stream({ ...call.config, messages, system, purpose, signal: own.signal });
    let text = "";
    for await (const chunk of stream) {
      if (chunk?.type === "text-delta") text += chunk.text ?? "";
      if (chunk?.block?.text) text += chunk.block.text;
    }
    return text;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onParentAbort);
  }
}

function parseJsonLoose(text) {
  const start = String(text).indexOf("{");
  const end = String(text).lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("parse_error: no JSON object in model output");
  return JSON.parse(String(text).slice(start, end + 1));
}

function isNearDuplicate(content, kept, threshold) {
  const grams = bigramSet(content);
  return kept.some((item) => jaccard(grams, bigramSet(item.content)) >= threshold);
}

export { WEIGHTS };
