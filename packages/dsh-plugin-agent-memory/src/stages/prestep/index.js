/**
 * prestep 编排阶段（设计 §4）。
 *
 * 钩子：`agent/pre-step`（waterfall，payload {agent, messages, turn, step, signal}）。
 * 全链路 try/catch fail-open：任何一步异常都本轮无上下文放行，绝不抛异常中止 turn（F §Q3）。
 * 本模块不依赖 reflect 阶段；跨阶段状态只经 MemoryPort / 审计 / 队列落盘（§2.2）。
 */
import { join } from "node:path";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { stderr } from "node:process";
import { loadConfig, readSidecarYaml, resolveSidecarConfig } from "../../shared/config/index.js";
import { createAudit } from "../../shared/audit/index.js";
import { createMemoryPort } from "../../shared/memory-port/index.js";
import {
  extractQuery,
  selectSwitches,
  thresholdFilter,
  normalizeScores,
  dedupe,
  applyDecay,
  budgetTrim,
  assembleBlocks,
} from "./pipeline.js";
import { parseScopeCarrier, resolvePackagePath, resolveSidecarPath } from "../../shared/types.js";

/**
 * @param {object} ctx DSH 上下文
 * @param {object} deps
 * @param {Record<string,unknown>} deps.patchConfig DSH patch 行 config
 * @param {{packageDir:string}} deps.paths
 * @param {import('node:fs')} [deps.fs]
 */
export function registerPrestep(ctx, deps) {
  const fs = deps.fs ?? { readFileSync, statSync };

  // D8：动态注入闭包。apply 阶段（prestep 开启时）一次性向 systemPrompt 注册 context 条目，
  // `text` 为函数，宿主在每轮 systemPrompt 组装期调用并读取本闭包当前值；headless 每轮
  // 新进程，闭包不跨轮污染。disposer 拿住以备随上下文回收。
  const pendingInjectionText = { value: "" };
  // disposer 拿住以备随上下文回收（Cordis effect  disposer）。
  const heldDisposers = [];
  let contextReady = false;
  try {
    if (ctx.systemPrompt && typeof ctx.systemPrompt.context === "function") {
      heldDisposers.push(
        ctx.systemPrompt.context({
          name: "agent-memory",
          order: 100,
          text: () => pendingInjectionText.value,
        }),
      );
      contextReady = true;
    }
  } catch {
    contextReady = false;
    heldDisposers.length = 0;
  }

  function reloadConfig() {
    const basePath = join(deps.paths.packageDir, "config", "base.yaml");
    const base = readSidecarYaml({ fs, filePath: basePath })?.data ?? {};
    // D3：configDir 相对包目录解析，不依赖进程 cwd；优先级 patch ＞ base；overlay 位于 configDir 下。
    const rawConfigDir = deps.patchConfig?.configDir ?? base.configDir ?? "./data";
    const configDir = resolvePackagePath(deps.paths.packageDir, rawConfigDir);
    const overlayPath = resolveSidecarPath(configDir, "plugin.yaml");
    let overlay = {};
    try {
      overlay = readSidecarYaml({ fs, filePath: overlayPath })?.data ?? {};
    } catch {
      overlay = {};
    }
    const merged = loadConfig(deps.patchConfig ?? {}, { base, overlay });
    // D3/D4：侧车路径统一归一；scopeCarrier.path 作为 configDir 子路径只拼一次。
    return resolveSidecarConfig(merged, { packageDir: deps.paths.packageDir });
  }

  ctx.on("agent/pre-step", async (payload, next) => {
    const t0 = Date.now();
    let audit = null;
    let degrade = null;
    try {
      const config = reloadConfig();

      // D6：每轮重读配置后复查总开关与阶段开关；关闭则立即放行（注册期之外的侧车关闭同样生效）。
      if (config.enabled === false || config.stages?.prestep?.enabled === false) {
        return await next();
      }

      const agent = payload?.agent;
      const sessionId = agent?.id ?? "anonymous";
      audit = createAudit({
        auditPath: config.observability.auditPath,
        metricsPath: config.observability.metricsPath,
        sessionId,
      });

      // 2. 取 query；空 → fail-open（§4.2）
      const { query } = extractQuery(payload?.messages, agent);
      if (!query) {
        degrade = "empty_query";
        audit.record({ stage: "prestep", event: "switch", degrade });
        audit.metric("degrade", 1, { reason: degrade });
        return await next();
      }

      // 3. 读 scope 载体；缺/非法 → fail-open（§8.1）
      let carrier;
      try {
        const carrierText = fs.readFileSync(config.scopeCarrier.path, "utf8");
        carrier = parseScopeCarrier(JSON.parse(carrierText));
      } catch (err) {
        degrade = "scope_missing";
        audit.record({ stage: "prestep", event: "switch", degrade, error: { code: "CARRIER_INVALID", message: String(err?.message ?? err) } });
        audit.metric("degrade", 1, { reason: degrade });
        return await next();
      }

      // 4. 信号开关（§4.3）
      const historyTurns = historyCount(payload?.messages, agent);
      const switches = selectSwitches({
        query,
        historyTurns,
        configured: config.recall.switches,
      });

      // 5. 检索：记忆路经 MemoryPort；知识/规则/参数由网关 plan 装配（一期未接，§13-4）
      const port = createMemoryPort({ ctx, config, sessionId, audit });
      const candidates = [];
      let readDegrade = null;
      if (switches.memory) {
        const scope = carrier.scopes[carrier.scopes.length - 1];
        const readResult = await port.read({ scope, query, topK: config.recall.topK.memory, mode: "basic" }, agent);
        readDegrade = readResult.degrade ?? null;
        for (const record of readResult.records ?? []) {
          candidates.push({
            id: record.id,
            lib: "memory",
            scopeLevel: scope.level,
            content: record.content,
            score: record.score ?? 0,
            tags: record.tags ?? [],
            entities: record.entities ?? [],
            createdAt: record.createdAt ?? null,
            provenance: record.provenance,
            category: record.category,
            key: record.id,
          });
        }
      }

      // 6–9. 门槛 → 归一 → 去重 → 衰减 → 预算裁剪（纯函数管线）
      const threshold = thresholdFilter(candidates, config.recall.thresholds);
      const normalized = normalizeScores(threshold.kept);
      const dedup = dedupe(normalized, config.recall.dedup.jaccard);
      const decay = applyDecay(dedup.kept, halfLifeMap(config));
      const budget = budgetTrim(decay.kept, config.budget);
      const blocks = assembleBlocks(budget.kept);

      // 队列补写（§7.4：deferUntilNextPrestep）
      await port.flushQueue(agent);

      // 10–11. 装配 + 注入（主路由 systemPrompt 动态 context 投影，不落盘；§4.10 / D8）
      const injectedTokens = blocks.reduce((sum, block) => sum + block.length, 0);
      pendingInjectionText.value = blocks.length > 0 ? blocks.join("\n\n") : "";
      if (blocks.length > 0) {
        inject(ctx, agent, pendingInjectionText.value, audit, contextReady);
      }

      audit.record({
        stage: "prestep",
        event: "recall",
        queryHash: hashQuery(query),
        scopeLevels: carrier.scopes.map((s) => s.level),
        switchUsed: switches,
        candidatesIn: candidates.length,
        kept: budget.kept.length,
        dropped: threshold.thresholdDrop + dedup.dedupDrop + decay.decayDrop + budget.budgetDrop,
        dedupDrop: dedup.dedupDrop,
        decayDrop: decay.decayDrop,
        thresholdDrop: threshold.thresholdDrop,
        budgetDrop: budget.budgetDrop,
        injectedTokens,
        latencyMs: Date.now() - t0,
        degrade: readDegrade,
      });
      audit.metric("hit_rate", candidates.length > 0 ? 1 : 0);
      audit.metric("injected_tokens", injectedTokens);
      return await next();
    } catch (err) {
      // 兜底：未捕获异常 → 无上下文放行 + 告警（§4.12）
      if (audit) {
        audit.record({ stage: "prestep", event: "error", degrade: "internal_error", error: { message: String(err?.message ?? err) } });
      } else {
        stderr.write(`[memory-plugin] prestep fatal: ${String(err?.message ?? err)}\n`);
      }
      return await next();
    }
  });
}

function historyCount(messages, agent) {
  if (Array.isArray(messages) && messages.length > 0) return messages.length;
  try {
    return agent?.session?.deriveMessages?.()?.length ?? 0;
  } catch {
    return 0;
  }
}

function halfLifeMap(config) {
  const d = config.recall.decay;
  // 键同时覆盖项目类别（decision/temp）与原生类别（decision/context/insight），
  // 按 §5.5 表归并到半衰期类型（work_fact / task_conclusion / evidence）。
  return {
    preference: d.halfLifePreferenceDays,
    fact: d.halfLifeFactDays,
    work_fact: d.halfLifeWorkFactDays,
    decision: d.halfLifeWorkFactDays,
    task_conclusion: d.halfLifeTaskConclusionDays,
    temp: d.halfLifeTaskConclusionDays,
    context: d.halfLifeTaskConclusionDays,
    lesson: d.halfLifeLessonDays,
    evidence: d.halfLifeEvidenceDays,
    insight: d.halfLifeEvidenceDays,
  };
}

/**
 * 本轮装配文本已写入闭包（D8）。主路由 context 条目在 apply 期一次性注册，每轮由宿主
 * 组装期调用 text 函数读取闭包；仅当主路由注册不可用时走兜底 agent.inject。
 * 兜底内外均 try/catch，任何分支都不得抛异常中止 turn；不可用记 `injection_unavailable`。
 * @param {object} ctx
 * @param {object} agent
 * @param {string} text
 * @param {import("../../shared/audit/index.js").Audit|null} audit
 * @param {boolean} contextReady 主路由 context 是否注册成功
 */
function inject(ctx, agent, text, audit, contextReady) {
  if (contextReady) return;
  // 兜底路由②：agent.inject 入下一收件箱（§4.10）
  try {
    if (agent && typeof agent.inject === "function") {
      agent.inject({
        role: "user",
        content: [{ type: "text", text }],
        source: { kind: "dsh-plugin-agent-memory" },
      });
      return;
    }
    recordUnavailable(audit);
  } catch {
    recordUnavailable(audit);
  }
}

function recordUnavailable(audit) {
  audit?.record({ stage: "prestep", event: "switch", degrade: "injection_unavailable" });
  audit?.metric("degrade", 1, { reason: "injection_unavailable" });
}

function hashQuery(query) {
  return createHash("sha256").update(query).digest("hex").slice(0, 16);
}
