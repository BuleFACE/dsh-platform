/**
 * MemoryPort：本包对 stages 暴露的唯一记忆出入口（设计 §7）。
 *
 * - 主通路 tool：`ctx.tools.execute` 代调 `mnemon_recall` / `mnemon_remember`；
 * - 备选/降级 queue：前置不满足时入队，下一轮 prestep 补写；`queued` 不假 committed；
 * - 不 import 任何记忆 SDK / HTTP 直连；四级 scope 只透传，spaceRef 原样透传为 Space 标识，
 *   不在本层做标识拼接或派生；不引入记忆 SDK，不拼其内部用户/代理标识（设计 §8.2 / 判据 6）。
 */
import { randomUUID, createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout, clearTimeout } from "node:timers";
import { CATEGORY_TO_MNEMON, scopeLevelLabel } from "../types.js";

/** 队列补写重试节奏（§7.4 冻结：1s / 5s / 15s，耗尽入 dead/）。 */
const RETRY_DELAYS_MS = Object.freeze([1000, 5000, 15000]);
/** 单会话队列积压上限（§5.5）。 */
const MAX_QUEUE_PER_SESSION = 100;
/** 单条正文上限（§7.5，保守低于 native 8000 / runtime 8192）。 */
const MAX_CONTENT_CHARS = 2000;

const ERROR_CODES = Object.freeze([
  "SCOPE_RESOLVE_MISS",
  "VALIDATION",
  "MEMORY_UNAVAILABLE",
  "RATE_LIMITED",
  "WRITE_REJECTED",
  "VIEW_OFFER_MISSING",
  "AGENT_MISSING",
  "SUBAGENT_NO_RESULT",
]);

function codeFromError(err) {
  const message = String(err?.message ?? err ?? "");
  if (/require a live DSH agent|AGENT_MISSING/i.test(message)) return "AGENT_MISSING";
  if (/not offered by the current View/i.test(message)) return "VIEW_OFFER_MISSING";
  if (/subagent completed without recording/i.test(message)) return "SUBAGENT_NO_RESULT";
  if (/runtime-capacity/i.test(message)) return "WRITE_REJECTED";
  if (/rate.?limit|429|RATE_LIMITED/i.test(message)) return "RATE_LIMITED";
  if (/timed out|aborted|timeout|MEMORY_UNAVAILABLE/i.test(message)) return "MEMORY_UNAVAILABLE";
  return "MEMORY_UNAVAILABLE";
}

function scopeId(scope) {
  if (!scope) return "none";
  const id = scope.userId ?? scope.projectId ?? scope.assistantId ?? "";
  return `${scope.level}:${id}`;
}

function idempotencyKey(input) {
  const base = [scopeId(input.scope), input.content, input.turn ?? "", input.category ?? ""].join("|");
  return createHash("sha256").update(base).digest("hex").slice(0, 24);
}

/** confidence → importance 映射（§7.2：≥0.8→5，0.6–0.8→4，0.4–0.6→3，<0.4 不写）。 */
export function importanceFromConfidence(confidence) {
  if (typeof confidence !== "number") return 3;
  if (confidence >= 0.8) return 5;
  if (confidence >= 0.6) return 4;
  return 3;
}

/**
 * 持久 scope 分片键（D7）：headless 每轮新 sessionId，队列不能按 sessionId 分片，
 * 否则跨轮补写永远命中不到。分片键只取稳定 scopeRef（level + 持久标识），
 * 不拼记忆 SDK 标识或其内部用户/代理字段。
 * @param {object|null|undefined} scope
 * @returns {string}
 */
function partitionOf(scope) {
  if (!scope) return "anon";
  const id = scope.userId ?? scope.projectId ?? scope.assistantId ?? "";
  const base = `${scope.level ?? "none"}:${id}`;
  return `p-${createHash("sha256").update(base).digest("hex").slice(0, 24)}`;
}

/**
 * @param {object} io
 * @param {string} io.queuePath
 * @param {import('../audit/index.js').Audit} [io.audit]
 */
function queueStore({ queuePath, audit }) {
  const DEAD_DIR = "dead";
  const COMMITTED_DIR = "committed";

  function dirFor(scope) {
    return join(queuePath, partitionOf(scope));
  }

  function recordPath(scope, clientRequestId) {
    return join(dirFor(scope), `${clientRequestId}.json`);
  }

  /** 遍历所有持久 scope 分片下的活动记录（排除 committed/ 与 dead/）。 */
  function listQueued() {
    const records = [];
    let entries;
    try {
      entries = readdirSync(queuePath, { withFileTypes: true });
    } catch {
      return records;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === DEAD_DIR || entry.name === COMMITTED_DIR) continue;
      const partDir = join(queuePath, entry.name);
      let files;
      try {
        files = readdirSync(partDir).filter((f) => f.endsWith(".json"));
      } catch {
        continue;
      }
      for (const f of files) {
        try {
          records.push(JSON.parse(readFileSync(join(partDir, f), "utf8")));
        } catch {
          /* 损坏记录跳过，不阻断队列 */
        }
      }
    }
    return records;
  }

  function enqueue(record) {
    const dir = dirFor(record.scope);
    mkdirSync(dir, { recursive: true });
    const existing = recordPath(record.scope, record.clientRequestId);
    let already = false;
    try {
      statSync(existing);
      already = true;
    } catch {
      already = false;
    }
    if (already) return { status: "queued", dedup: true, clientRequestId: record.clientRequestId };
    writeFileSync(existing, JSON.stringify(record, null, 2), "utf8");
    return { status: "queued", dedup: false, clientRequestId: record.clientRequestId };
  }

  /** 跨分片定位活动记录（新进程/新 turn 下补写，分片键仍由记录内 scope 推导）。 */
  function locateActive(clientRequestId) {
    for (const record of listQueued()) {
      if (record.clientRequestId === clientRequestId) return record;
    }
    return null;
  }

  function markCommitted(clientRequestId, providerReceipt) {
    const record = locateActive(clientRequestId);
    if (!record) return;
    record.status = "committed";
    record.committedAt = new Date().toISOString();
    record.providerReceipt = providerReceipt ?? null;
    // 提交成功后从活动队列移出，归档到 committed/<partition>/；回执同时由审计记录保留，不进入 dead/。
    const committedDir = join(queuePath, COMMITTED_DIR, partitionOf(record.scope));
    mkdirSync(committedDir, { recursive: true });
    const committedTarget = join(committedDir, `${clientRequestId}.json`);
    const activePath = recordPath(record.scope, clientRequestId);
    try {
      renameSync(activePath, committedTarget);
    } catch {
      /* 归档目标已存在时以覆盖写为准；活动记录删除失败不回滚提交结果 */
    }
    writeFileSync(committedTarget, JSON.stringify(record, null, 2), "utf8");
    audit?.record({ stage: "port", event: "write", status: "committed", clientRequestId, metrics: { queuedReplay: true } });
  }

  function moveToDead(record, reason) {
    const deadDir = join(queuePath, DEAD_DIR, partitionOf(record.scope));
    mkdirSync(deadDir, { recursive: true });
    const dead = { ...record, status: "dead", deadReason: reason, deadAt: new Date().toISOString() };
    const deadTarget = join(deadDir, `${record.clientRequestId}.json`);
    writeFileSync(deadTarget, JSON.stringify(dead, null, 2), "utf8");
    try {
      renameSync(recordPath(record.scope, record.clientRequestId), deadTarget);
    } catch {
      /* 忽略 */
    }
  }

  function backpressureReached() {
    return listQueued().length >= MAX_QUEUE_PER_SESSION;
  }

  /** 覆盖持久化重试记录（补写轮次/下次重试时间，不做幂等去重）。 */
  function persist(record) {
    writeFileSync(recordPath(record.scope, record.clientRequestId), JSON.stringify(record, null, 2), "utf8");
  }

  return { enqueue, persist, listQueued, markCommitted, moveToDead, backpressureReached };
}

/**
 * 创建 MemoryPort 门面。
 * @param {object} io
 * @param {any} io.ctx DSH 上下文（tools 服务经 ctx.tools 访问）
 * @param {Readonly<Record<string,unknown>>} io.config 已校验配置
 * @param {import('../audit/index.js').Audit} [io.audit]
 * @param {() => number} [io.clock]
 */
export function createMemoryPort({ ctx, config, audit, clock = Date.now }) {
  // D7：队列分片键为持久 scope 键；sessionId 只用于审计落盘分文件（审计在阶段层构造），
  // 不参与队列分区，故本门面不再接收 sessionId。
  const queue = queueStore({ queuePath: config.write.queuePath, audit });
  const recentWrites = new Map(); // 进程内滑动窗口（单 turn 进程模型；跨轮状态落队列文件）

  function agentAlive(agent) {
    return Boolean(agent && !agent.disposed && agent.session);
  }

  /** 通路选择（§7.3 规则表；auto 每轮按前置条件重判）。 */
  function resolveTransport(agent) {
    const transport = config.memory.transport;
    if (transport === "queue") return "queue";
    if (transport === "tool") return "tool";
    return agentAlive(agent) ? "tool" : "queue";
  }

  async function executeTool(agent, name, args, timeoutMs) {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(new Error("tool timeout")), timeoutMs);
    try {
      const res = await ctx.tools.execute({
        callId: `mem-${randomUUID()}`,
        name,
        arguments: args,
        signal: abort.signal,
        ...(agent ? { agent } : {}),
      });
      if (res && res.isError) {
        const errMessage = res.error?.message ?? res.content ?? String(res.error ?? "tool error");
        return { ok: false, code: codeFromError({ message: errMessage }), raw: errMessage };
      }
      return { ok: true, result: res };
    } catch (err) {
      return { ok: false, code: codeFromError(err), raw: String(err?.message ?? err) };
    } finally {
      clearTimeout(timer);
    }
  }

  function rateLimited(scope) {
    const key = scopeId(scope);
    const now = clock();
    const windowMs = 60_000;
    const hits = (recentWrites.get(key) ?? []).filter((t) => now - t < windowMs);
    recentWrites.set(key, hits);
    if (hits.length >= config.write.rateLimit.perSpacePerMinute) return true;
    hits.push(now);
    recentWrites.set(key, hits);
    return false;
  }

  /**
   * 写入记忆（§7.1 write）。
   * @param {object} input
   * @param {import('../../types.js').ContractScope} input.scope
   * @param {string} input.content
   * @param {string} [input.label]
   * @param {number} [input.confidence]
   * @param {string} [input.category]
   * @param {number} [input.importance]
   * @param {string[]} [input.tags]
   * @param {string[]} [input.entities]
   * @param {{kind:string,id:string}} [input.actor]
   * @param {string} [input.clientRequestId]
   * @param {number} [input.turn]
   * @param {any} [agent]
   */
  async function write(input, agent) {
    if (!input || typeof input.content !== "string" || !input.content.trim()) {
      return fail("VALIDATION", "content is required");
    }
    if (!input.scope) return fail("VALIDATION", "scope is required");

    const clientRequestId = input.clientRequestId || idempotencyKey(input);
    if (rateLimited(input.scope)) {
      audit?.record({ stage: "port", event: "write", status: "failed", clientRequestId, error: { code: "RATE_LIMITED" } });
      return { id: null, status: "failed", clientRequestId, code: "RATE_LIMITED" };
    }

    const transport = resolveTransport(agent);
    if (transport === "queue") {
      return enqueueWrite(input, clientRequestId);
    }

    const mapped = mapWriteArgs(input);
    const outcome = await executeTool(agent, "mnemon_remember", mapped, config.memory.toolTimeoutMs);
    if (outcome.ok) {
      const receipt = extractReceipt(outcome.result);
      audit?.record({ stage: "port", event: "write", status: "committed", clientRequestId, providerReceipt: receipt });
      return { id: receipt?.id ?? clientRequestId, status: "committed", clientRequestId, providerReceipt: receipt };
    }

    if (config.memory.transport === "tool") {
      audit?.record({ stage: "port", event: "write", status: "failed", clientRequestId, error: { code: outcome.code, message: outcome.raw } });
      return { id: null, status: "failed", clientRequestId, code: outcome.code };
    }
    // auto：tool 前置/执行失败 → 降级队列，不假 committed
    const queued = enqueueWrite(input, clientRequestId, outcome.code);
    return { ...queued, code: outcome.code, degradedFrom: outcome.code };
  }

  function mapWriteArgs(input) {
    const content = input.content.length > MAX_CONTENT_CHARS ? input.content.slice(0, MAX_CONTENT_CHARS) : input.content;
    const tags = [...(input.tags ?? [])];
    if (input.label) tags.unshift(`label:${input.label}`);
    const args = {
      content,
      category: CATEGORY_TO_MNEMON[input.category] ?? "general",
      importance: input.importance ?? importanceFromConfidence(input.confidence),
      tags,
      source: "agent",
      entities: input.entities ?? [],
    };
    // spaceRef 原样透传，不在本层派生任何 Space 标识（§8.2）
    if (input.scope.spaceRef) args.memoryBodyId = input.scope.spaceRef;
    return args;
  }

  function enqueueWrite(input, clientRequestId, degradedFrom = null) {
    if (queue.backpressureReached()) {
      audit?.depositDraft("port", { kind: "backpressure", candidates: [{ content: input.content, category: input.category }] });
      return { id: null, status: "failed", clientRequestId, code: "MEMORY_UNAVAILABLE", degrade: "queue_backpressure" };
    }
    const record = {
      clientRequestId,
      scope: input.scope,
      content: input.content,
      label: input.label ?? null,
      confidence: input.confidence ?? null,
      category: input.category ?? null,
      importance: input.importance ?? null,
      tags: input.tags ?? [],
      entities: input.entities ?? [],
      actor: input.actor ?? null,
      turn: input.turn ?? null,
      enqueuedAt: new Date(clock()).toISOString(),
      status: "queued",
      attempts: 0,
      nextAttemptAt: null,
      degradedFrom,
    };
    const result = queue.enqueue(record);
    audit?.record({ stage: "port", event: "write", status: "queued", clientRequestId, degrade: degradedFrom });
    return { id: null, status: "queued", clientRequestId, dedup: result.dedup };
  }

  /**
   * 召回（§7.1 read）。
   * @param {object} input {scope, query, topK, mode, category}
   * @param {any} [agent]
   */
  async function read(input, agent) {
    if (!input.scope) return { records: [], code: "VALIDATION" };
    if (!agentAlive(agent)) {
      return { records: [], code: "AGENT_MISSING", degrade: "agent_missing" };
    }
    const transport = resolveTransport(agent);
    if (transport === "queue") {
      return { records: [], degrade: "memory_unavailable" };
    }
    const args = {
      query: String(input.query ?? "").slice(0, 500),
      limit: input.topK,
      mode: input.mode ?? "basic",
    };
    if (input.category) args.category = input.category;
    if (input.scope.spaceRef) args.memoryBodyIds = [input.scope.spaceRef];
    const outcome = await executeTool(agent, "mnemon_recall", args, config.recall.timeoutMs.memory);
    if (!outcome.ok) {
      audit?.record({ stage: "port", event: "read", error: { code: outcome.code, message: outcome.raw } });
      return { records: [], code: outcome.code, degrade: codeToDegrade(outcome.code) };
    }
    const records = normalizeRecords(outcome.result);
    return { records };
  }

  function normalizeRecords(result) {
    const insights = Array.isArray(result?.value) ? result.value : Array.isArray(result) ? result : [];
    return insights.map((insight) => ({
      id: insight.id ?? insight.memoryBodyId ?? randomUUID(),
      content: insight.content ?? "",
      scope: null,
      label: null,
      confidence: insight.confidence != null ? Number(insight.confidence) : undefined,
      category: insight.category ?? "general",
      tags: insight.tags ?? [],
      entities: insight.entities ?? [],
      source: insight.source ?? null,
      score: typeof insight.score === "number" ? insight.score : undefined,
      createdAt: insight.createdAt ?? null,
      provenance: {
        memoryBodyId: insight.memoryBodyId ?? insight.memoryBodyName ?? null,
        memoryProviderId: insight.memoryProviderId ?? null,
        memoryProviderLabel: insight.memoryProviderLabel ?? null,
      },
    }));
  }

  /**
   * 下一轮 prestep 补写：消费本会话队列（§7.4）。
   * @param {any} agent
   * @returns {Promise<{committed:number, retried:number, dead:number}>}
   */
  async function flushQueue(agent) {
    const summary = { committed: 0, retried: 0, dead: 0 };
    if (!config.write.deferUntilNextPrestep) return summary;
    const now = clock();
    for (const record of queue.listQueued()) {
      if (record.nextAttemptAt && record.nextAttemptAt > now) continue;
      const mapped = mapWriteArgs(record);
      const outcome = await executeTool(agent, "mnemon_remember", mapped, config.memory.toolTimeoutMs);
      if (outcome.ok) {
        queue.markCommitted(record.clientRequestId, extractReceipt(outcome.result));
        summary.committed += 1;
        continue;
      }
      record.attempts += 1;
      if (record.attempts >= RETRY_DELAYS_MS.length) {
        queue.moveToDead(record, outcome.code);
        summary.dead += 1;
        audit?.record({ stage: "port", event: "write", status: "dead", clientRequestId: record.clientRequestId, error: { code: outcome.code } });
      } else {
        record.nextAttemptAt = now + RETRY_DELAYS_MS[record.attempts - 1];
        queue.persist(record);
        summary.retried += 1;
      }
    }
    return summary;
  }

  return { write, read, flushQueue, resolveTransport, agentAlive, ERROR_CODES };
}

function extractReceipt(result) {
  if (!result) return null;
  if (typeof result === "object") {
    const value = result.value ?? result;
    return { id: value.id ?? value.memoryBodyId ?? null, action: value.action ?? null, raw: value };
  }
  return { id: null, raw: String(result) };
}

function codeToDegrade(code) {
  switch (code) {
    case "AGENT_MISSING":
      return "agent_missing";
    case "VIEW_OFFER_MISSING":
      return "view_offer_missing";
    case "SUBAGENT_NO_RESULT":
      return "subagent_no_result";
    default:
      return "memory_unavailable";
  }
}

function fail(code, message) {
  return { id: null, status: "failed", code, error: message };
}

export { scopeLevelLabel };
