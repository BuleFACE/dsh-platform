/**
 * B29-I44 · 唤醒执行（`WakeRunner` 的真实现）。
 *
 * 定位：I43 的唤醒循环只负责「拉消息 / 排队 / 记账重试」，**它不知道管家怎么"想一件事"**。
 * 本条就是补上那一段：把一个组织事件变成一轮真实的模型交互 ——
 *
 *   wake_log.start → 开/续接管家会话 → 绑预设与 MCP（I41）→ 发 prompt（经 facade，服务令牌）
 *   → 取回结果写回会话 → wake_log.finish
 *
 * 三条硬口径：
 *   1. **一轮唤醒 = 一行 `wake_log`**：`start` 在任何外部调用之前，`finish` 在 finally 语义里落。
 *      这样"跑到一半崩了"也有 `running` 行可查（I42 的 `running` 只能由 `start` 产生）。
 *   2. **不做自己的重试循环**：失败只如实回 `{outcome:'failed', retryable}`，重投由 I43 的队列 + I45 的
 *      上限闸决定。**尤其 401/403 一律 `retryable:false`**——令牌不对重试一万次也不会对，只会把
 *      `max_deliver` 烧光、把 org 卡在执行循环里。这是"facade 401 不死循环"的实现点。
 *   3. **所有外部依赖都是端口**：会话（开/写）、facade（模型）、wake_log 三件事各一个 port。
 *      单测给替身即可跑完"新开/续接/失败"全部分支；真机再把真实现接上（`butler.module.ts` 装配）。
 *
 * 边界：本条不解析事件语义（prompt 由 `buildWakePrompt` 统一生成，可注入覆盖）、不调工具
 * （工具在 MCP 面，由会话绑定喂给模型）、不实现预算/配额（归 I45 的 governor）。
 */

import type { OrgEvent } from '@dsh/shared';

import type { WakeRoundInput, WakeRoundResult, WakeRunner } from './wake-loop.js';

/** 管家主体：`butler:<orgId>`（与 I43 的「自己」判定同一口径）。 */
export function butlerPrincipal(orgId: string): string {
  return `butler:${orgId}`;
}

/** 默认超时：一轮唤醒 60s 已经远超"演示期一次模型调用"的耗时。 */
export const DEFAULT_WAKE_TIMEOUT_MS = 60_000;

/* ───────────────────────────── 端口 ───────────────────────────── */

/** 会话面：开/续接 + 写回一轮对话。真实现接 `session` 服务；单测给替身。 */
export interface WakeSessionPort {
  openOrResume(input: { orgId: string; principal: string; triggerEventId: string }): Promise<{
    sessionId: string;
    /** true = 命中了已有会话（续接），false = 新开。 */
    resumed: boolean;
    /** 本轮绑定的管家 agent id（I45b 起从装配结果回填 wake_log）。 */
    agentId: string;
    /** 本轮绑定的预设 id。 */
    presetId: string;
  }>;
  appendTurn(input: {
    sessionId: string;
    orgId: string;
    principal: string;
    role: 'user' | 'assistant';
    content: string;
    triggerEventId: string;
  }): Promise<void>;
}

/**
 * 模型面：经 facade 走一轮对话。**服务令牌由实现方带**（`Authorization: Bearer <平台令牌>`，
 * `act=service`、`scope` 至少含 `session:read`），本文件只管把 prompt 递过去并判结果。
 */
export interface FacadeChatPort {
  chat(input: {
    principal: string;
    sessionId: string;
    orgId: string;
    prompt: string;
    triggerEventId: string;
  }): Promise<{ ok: true; content: string } | { ok: false; status: number; code?: string; message?: string }>;
}

/** 记账面：`wake_log` 的 start/finish（I42 的 `WakeLogRepository` 天然满足）。 */
export interface WakeLogPort {
  start(input: { orgId: string; triggerEventId: string; sessionId?: string | null }): Promise<{ wakeId: string }>;
  finish(
    wakeId: string,
    input: {
      outcome: 'ok' | 'failed' | 'dead';
      sessionId?: string | null;
      /** 上游失败码 + message（仅失败落账；成功或无上游细节时为 NULL）。 */
      reason?: string | null;
      /** 归属 agent id；本轮链路尚无来源，恒为 NULL（I45b 接通会话装配后回填）。 */
      agentId?: string | null;
      /** 归属 preset id；同上，恒为 NULL。 */
      presetId?: string | null;
    },
  ): Promise<unknown>;
}

export interface WakeRunnerOptions {
  session: WakeSessionPort;
  facade: FacadeChatPort;
  wakeLog: WakeLogPort;
  /** 事件 → prompt。缺省 `buildWakePrompt`（含 org/type/event_id/发生时间/主体）。 */
  buildPrompt?: (input: WakeRoundInput) => string;
  /** 单轮超时；超时按 `failed` + `retryable:true` 回（模型慢不等于令牌错）。 */
  timeoutMs?: number;
  /** 观测：失败只记一行，不抛。 */
  onError?: (error: Error, context: { phase: 'wake-log' | 'session' | 'facade' | 'write-back'; orgId: string }) => void;
}

/* ───────────────────────────── prompt ───────────────────────────── */

/**
 * 缺省 prompt：把事件信封的关键字段摊平给模型。
 *
 * 刻意**不做语义解释**（"这个事件意味着什么"交给模型）：一旦在这里写业务规则，
 * 规则就会散落到 prompt 里，改一次要发一次版。这里只保证"模型能看见发生了什么"。
 */
export function buildWakePrompt(input: WakeRoundInput): string {
  const event: OrgEvent = input.event;
  const lines = [
    `你被唤醒了一次。以下是一条组织事件，请判断是否需要采取行动，并给出结论。`,
    ``,
    `- 组织：${input.orgId}`,
    `- 事件类型：${event.type}（domain=${event.domain}）`,
    `- 事件 id：${event.event_id}`,
    `- 发生时间：${event.occurred_at}`,
    `- 事件主体：${event.subject_ref}`,
    `- 投递次数：${String(input.deliveryCount)}`,
  ];
  if (event.idempotency_key !== undefined) lines.push(`- 幂等键：${event.idempotency_key}`);
  if (event.causation_id !== undefined) lines.push(`- 因果 id：${event.causation_id}`);
  lines.push('', '如需行动，直接给出要做什么；不需要行动就说明原因。不要复述本提示。');
  return lines.join('\n');
}

/* ───────────────────────────── 运行时 ───────────────────────────── */

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * reason 落库长度上限：上游 message 可能很长（整段错误页 / 堆栈 / 转义 JSON），
 * 截断避免一行 `wake_log` 被撑爆；截断尾标明确标出「被截过」，排查时不会误读全文。
 */
export const MAX_WAKE_REASON_LENGTH = 500;

/** 从未知异常里拆出上游错误码与 message：适配器错误带独立 code；取不到码记 UNKNOWN。 */
function describeUpstream(error: unknown): { code: string; message: string } {
  const maybeCode = (error as { code?: unknown } | null)?.code;
  const code = typeof maybeCode === 'string' && maybeCode.trim() !== '' ? maybeCode : 'UNKNOWN';
  const message = error instanceof Error && error.message !== '' ? error.message : String(error);
  return { code, message };
}

/** reason 落库前按上限截断（尾标 `…(truncated)`）。 */
function truncateReason(text: string): string {
  if (text.length <= MAX_WAKE_REASON_LENGTH) return text;
  return `${text.slice(0, MAX_WAKE_REASON_LENGTH)}…(truncated)`;
}

/** 超时包装：不取消下层的模型调用（那由 facade 自己管），只保证本条不会永远挂着。 */
async function withTimeout<T>(task: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      task,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} 超时（${String(ms)}ms）`)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * 造一个 `WakeRunner`。返回的函数**永不抛异常**：任何内部错误都归成 `{outcome:'failed'}`，
 * 因为 I43 的循环里抛出来只会变成一封投诉日志，而消息本身还要重投。
 */
export function createWakeRunner(options: WakeRunnerOptions): WakeRunner {
  const timeoutMs = options.timeoutMs ?? DEFAULT_WAKE_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) {
    throw new Error(`createWakeRunner：timeoutMs 非法（${String(options.timeoutMs)}）`);
  }
  const buildPrompt = options.buildPrompt ?? buildWakePrompt;

  const notify = (error: unknown, phase: 'wake-log' | 'session' | 'facade' | 'write-back', orgId: string): void => {
    try {
      options.onError?.(asError(error), { phase, orgId });
    } catch {
      // 观测自爆不拖垮唤醒
    }
  };

  return async (input: WakeRoundInput): Promise<WakeRoundResult> => {
    const principal = butlerPrincipal(input.orgId);
    const prompt = buildPrompt(input);

    /* ① 先记账：这一步失败就没法重试语义完备（没有 wakeId 无法 finish），直接按可重投失败回 */
    let wakeId: string;
    try {
      const started = await options.wakeLog.start({ orgId: input.orgId, triggerEventId: input.triggerEventId });
      wakeId = started.wakeId;
    } catch (error) {
      notify(error, 'wake-log', input.orgId);
      return { outcome: 'failed', reason: 'wake-log-start-failed', retryable: true };
    }

    // 会话装配结果归属：openOrResume 成功后回填；open 之前失败一律 null（不造值、不猜）。
    let openedAgentId: string | null = null;
    let openedPresetId: string | null = null;

    const finish = async (
      outcome: 'ok' | 'failed',
      sessionId: string | null,
      resultReason?: string,
      persistedReason?: string,
    ): Promise<WakeRoundResult> => {
      try {
        await options.wakeLog.finish(wakeId, {
          outcome,
          sessionId,
          reason: persistedReason === undefined ? null : truncateReason(persistedReason),
          // agent_id / preset_id：由会话装配结果带出；open 未成功则保持 null。
          agentId: openedAgentId,
          presetId: openedPresetId,
        });
      } catch (error) {
        // 记账失败不该掩盖真正的结论：结论照回，只记一行
        notify(error, 'wake-log', input.orgId);
      }
      return outcome === 'ok'
        ? { outcome: 'ok', ...(sessionId === null ? {} : { detail: `session=${sessionId}` }) }
        : { outcome: 'failed', reason: resultReason ?? 'wake-failed', retryable: retryableOf(resultReason) };
    };

    /* ② 开/续接管家会话 */
    let sessionId: string;
    try {
      const opened = await withTimeout(
        options.session.openOrResume({ orgId: input.orgId, principal, triggerEventId: input.triggerEventId }),
        timeoutMs,
        'session.openOrResume',
      );
      sessionId = opened.sessionId;
      openedAgentId = opened.agentId;
      openedPresetId = opened.presetId;
    } catch (error) {
      notify(error, 'session', input.orgId);
      const upstream = describeUpstream(error);
      return await finish(
        'failed',
        null,
        'session-open-failed',
        `session-open-failed:${upstream.code}:${upstream.message}`,
      );
    }

    /* ③ 把本轮 prompt 作为用户轮写进会话（模型侧要能看到"这次为什么被叫醒"） */
    try {
      await options.session.appendTurn({
        sessionId,
        orgId: input.orgId,
        principal,
        role: 'user',
        content: prompt,
        triggerEventId: input.triggerEventId,
      });
    } catch (error) {
      notify(error, 'write-back', input.orgId);
      const upstream = describeUpstream(error);
      return await finish(
        'failed',
        sessionId,
        'session-write-failed',
        `session-write-failed:${upstream.code}:${upstream.message}`,
      );
    }

    /* ④ 经 facade 跑一轮 */
    let reply: string;
    try {
      const result = await withTimeout(
        options.facade.chat({
          principal,
          sessionId,
          orgId: input.orgId,
          prompt,
          triggerEventId: input.triggerEventId,
        }),
        timeoutMs,
        'facade.chat',
      );
      if (!result.ok) {
        // 401/403 是"令牌不对"，重试不会变对 → retryable:false（这就是不死循环的实现点）
        const tag = `facade-${String(result.status)}${result.code === undefined ? '' : `-${result.code}`}`;
        const upstreamMessage = result.message === undefined || result.message === '' ? undefined : result.message;
        return await finish(
          'failed',
          sessionId,
          tag,
          upstreamMessage === undefined ? undefined : `${tag}:${upstreamMessage}`,
        );
      }
      reply = result.content;
    } catch (error) {
      notify(error, 'facade', input.orgId);
      const upstream = describeUpstream(error);
      return await finish(
        'failed',
        sessionId,
        'facade-error',
        `facade-error:${upstream.code}:${upstream.message}`,
      );
    }

    if (reply.trim() === '') {
      // 空回复当失败：写回一条空助手消息会让下一次唤醒看不出"上次其实没结论"
      return await finish('failed', sessionId, 'facade-empty-reply');
    }

    /* ⑤ 写回助手轮 */
    try {
      await options.session.appendTurn({
        sessionId,
        orgId: input.orgId,
        principal,
        role: 'assistant',
        content: reply,
        triggerEventId: input.triggerEventId,
      });
    } catch (error) {
      notify(error, 'write-back', input.orgId);
      const upstream = describeUpstream(error);
      return await finish(
        'failed',
        sessionId,
        'session-write-failed',
        `session-write-failed:${upstream.code}:${upstream.message}`,
      );
    }

    return await finish('ok', sessionId);
  };
}

/**
 * 哪些失败值得重投：**令牌/权限类一律不重投**，模型侧 5xx 与网络类重投。
 * reason 形如 `facade-401-UNAUTHORIZED`、`facade-503-UPSTREAM_UNAVAILABLE`、`facade-error`。
 */
export function retryableOf(reason: string | undefined): boolean {
  if (reason === undefined) return true;
  // 只有"令牌/权限不对"这类重试不会变对的失败不重投，其余（5xx、网络、写回、空回复、超时）都可重投
  return !(reason.startsWith('facade-401') || reason.startsWith('facade-403'));
}
