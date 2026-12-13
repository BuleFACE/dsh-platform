import { Logger } from '@nestjs/common';
import {
  EngineError,
  normalizeBridgeEvent,
  createBridgeStreamState,
  type BindPushEntry,
  type EngineAdapter,
  type EngineCapabilities,
  type EngineEvent,
  type SessionHandle,
  type SessionOpenRequest,
  type ToolCallResult,
  type TurnRequest,
} from '@dsh/shared';
import type { EngineResolver } from './resolver.js';
import { validateSessionId } from '../session/session-binding.js';

/**
 * 主体三元组的校验口径（B29-I08 本地实现）。
 * 与 `events/types.ts` 的 `PrincipalType`、R1 §5.6 的 executor 逻辑 id 四形态一致；
 * 之所以不 import `session/session-binding.ts` 的同名 helper——该 helper 由 I02 引入，
 * 而本条 branch 从 `7ce858f` 切出时还没有它，白名单也不含该文件。
 */
const PRINCIPAL_TYPE_SET: ReadonlySet<string> = new Set(['user', 'agent', 'service', 'system']);
const EXECUTOR_ID_RE = /^(local|(pc|pod|butler):[A-Za-z0-9][A-Za-z0-9._:-]*)$/;

export interface DshBridgePaths {
  openSession: string;
  stream: string;
  closeSession: string;
  /** 绑定推送路径（契约 §3.3）；缺省 `/v1/sessions/:id/bind`。 */
  bind?: string;
}

export interface DshBridgeAdapterConfig {
  baseUrl: string;
  timeoutMs: number;
  idleTimeoutMs: number;
  workspaceRoot: string;
  paths: DshBridgePaths;
  /** 桥内部端点令牌（X-Internal-Token）；与平台 archive.internalToken 同源注入，不新造鉴权。 */
  internalToken?: string;
  /**
   * 部署级默认 agent 预设 id（20 批预设 turn 通道）：非空时随 open 请求下推桥。
   * 缺省 / 空串＝dormant，open body 与既有契约逐字一致（不带 agentPreset 键）。
   */
  agentPresetDefault?: string;
}

interface RegistryEntry {
  engineUrl: string;
  bridgeSessionId: string;
}

/** 桥 turn 体的消息元素类型（`TurnRequest.messages` 的元素）。 */
type TurnMessage = TurnRequest['messages'][number];

/** 段与段之间的分隔：一个空行（单段产物不出现任何分隔）。 */
const INPUT_SEGMENT_SEPARATOR = '\n\n';

/**
 * 段标签：让模型把「系统指令段」与「对话段」区分开，而不是把 system 文本读成用户说的话。
 * 之所以用方括号标签而不是 `system: ` 前缀——标签只占一行、与内容用换行分隔，
 * 不会让多行 system 文本的后续行被误认为仍是同一行的前缀；也不与 Markdown 标题/引用语法冲突。
 */
const SYSTEM_SEGMENT_LABEL = '[system]';
const USER_SEGMENT_LABEL = '[user]';

function messageText(message: TurnMessage): string {
  if (typeof message.content === 'string') return message.content;
  return message.content
    .map((part) => (part.type === 'text' ? part.text : ''))
    .join('')
    .trim();
}

/**
 * B37-I02：装配桥 turn 的 `input` 文本。
 *
 * 生产链路（`session.service.ts:withContext`）把「对话者身份 + 四库上下文」拼成一条
 * `{ role: 'system' }` 放在 `turn.messages[0]`，其后才是用户消息；旧实现只 reverse 取
 * **最后一条 user**，于是整个 system 段被丢——人设与四库上下文在生产上从未到达模型。
 * 现口径（决策 A，2026-12-13）：
 *  - system 段逐条前置（保持原顺序），多条 user 逐条顺序合并，**一条都不丢**；
 *  - 段序恒为 system… → user…，段间一个空行；空/纯空白的段不产出（不产生空行或空标签）；
 *  - 形状：`[system]\n<文本>\n\n[user]\n<文本>`（各段打标签，见上）；
 *  - **无 system 且仅一条 user 时逐字返回该 user 文本**，与改造前单轮形态逐字一致
 *    （门户 B-lite 单轮链路零变化）。
 * 只消费 system / user 两类角色：assistant / tool 历史不并入 prompt（桥的 input 是「本轮用户输入」，
 * 会话历史由引擎侧会话日志自持），避免把半截对话拼成语义错乱的一段。
 * `messages` 缺失（B-lite `{text}` 体）时仍回退 `turn.text`，契约不破。
 */
function composeInput(turn: TurnRequest): string {
  // 24 批 2-1 适配（披露）：门户 B-lite 契约 turn 体为 {text}；messages 缺失时回退 text，
  // 保持 22 批流式链路不变（messages 存在时原逻辑优先）。
  const messages = Array.isArray(turn.messages) ? turn.messages : [];
  const systemSegments: string[] = [];
  const userSegments: string[] = [];
  for (const message of messages) {
    if (message.role === 'system') {
      const text = messageText(message);
      // 空白 system 段不产出：否则产物首部会出现空行/空标签（判据 4）。
      if (text.trim() !== '') systemSegments.push(text.trim());
    } else if (message.role === 'user') {
      const text = messageText(message);
      // 内容原样保留（不改写用户原文）；纯空白用户消息等同「没有用户输入」。
      if (text.trim() !== '') userSegments.push(text);
    }
  }
  if (systemSegments.length === 0 && userSegments.length === 0) {
    const direct = (turn as { text?: unknown }).text;
    return typeof direct === 'string' ? direct.trim() : '';
  }
  // 无 system 段：整段都是用户输入，**不打标签、不加前缀**（判据 4：首部不得出现空行或装饰性前缀）。
  // 单轮形态逐字返回（与改造前逐字一致）；多条 user 按原顺序以空行合并。
  if (systemSegments.length === 0) {
    return userSegments.length === 1
      ? (userSegments[0] as string)
      : userSegments.join(INPUT_SEGMENT_SEPARATOR);
  }
  // 有 system 段：打标签区分「系统指令」与「对话内容」，段序 system… → user…。
  const segments = [
    ...systemSegments.map((text) => `${SYSTEM_SEGMENT_LABEL}\n${text}`),
    ...userSegments.map((text) => `${USER_SEGMENT_LABEL}\n${text}`),
  ];
  return segments.join(INPUT_SEGMENT_SEPARATOR);
}

/**
 * dsh-bridge 适配器：消费引擎 Pod 内的引擎桥（phase1-interfaces.md §1）。
 *
 * - POST   {engineUrl}/v1/sessions            创建 / 磁盘续接会话
 * - POST   {engineUrl}/v1/sessions/{sid}/turns 起 turn 进程，stdout NDJSON 逐行透传
 * - DELETE {engineUrl}/v1/sessions/{sid}      回收桥内进程（磁盘会话数据保留）
 *
 * 事件归一委托给 shared 的 normalizeBridgeEvent；本类只负责网络读取、行切分、
 * 空闲超时、断流与“进程退出无 final”的错误兜底。地址/超时/路径全部来自配置。
 */
export class DshBridgeAdapter implements EngineAdapter {
  readonly kind = 'dsh-bridge';
  readonly capabilities: EngineCapabilities = {
    streaming: true,
    toolCall: true,
    cancel: false,
    resume: true,
    multiTurn: true,
  };

  private readonly registry = new Map<string, RegistryEntry>();
  private readonly logger = new Logger('DshBridgeAdapter');

  constructor(
    private readonly config: DshBridgeAdapterConfig,
    private readonly resolver?: EngineResolver,
  ) {}

  /**
   * 平台 sid → 桥会话 id 解析（归档读路径用）。
   *
   * 归档产物落在桥会话 id 名下；门户/平台按平台 sid 回查产物清单/下载时，
   * 经此映射到桥会话 id 再读 ArchiveStore。registry 未命中返回 undefined，
   * 调用方回退原 sid 行为（保持既有 local 形态兼容）。
   */
  lookupBridgeSessionId(platformSid: string): string | undefined {
    return this.registry.get(platformSid)?.bridgeSessionId;
  }

  private url(base: string, path: string, id?: string): string {
    const rendered = id ? path.replace(':id', encodeURIComponent(id)) : path;
    return new URL(rendered, base.endsWith('/') ? base : `${base}/`).toString();
  }

  /** 内部端点鉴权头；令牌未配置时不带（桥侧 fail-closed 401，不在适配器内伪造）。 */
  private internalHeaders(): Record<string, string> {
    return this.config.internalToken ? { 'x-internal-token': this.config.internalToken } : {};
  }

  private async requestJson<T>(engineUrl: string, method: string, path: string, body?: unknown, id?: string): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);
    try {
      const res = await fetch(this.url(engineUrl, path, id), {
        method,
        headers: { 'content-type': 'application/json', accept: 'application/json', ...this.internalHeaders() },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal,
      });
      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        throw new EngineError('ENGINE_UNAVAILABLE', `引擎桥返回 HTTP ${res.status}：${detail.slice(0, 200)}`, res.status >= 500);
      }
      if (res.status === 204) return {} as T;
      return (await res.json()) as T;
    } catch (error) {
      if (error instanceof EngineError) throw error;
      throw new EngineError('ENGINE_UNAVAILABLE', `引擎桥不可达：${String(error)}`, true);
    } finally {
      clearTimeout(timer);
    }
  }

  async openSession(request: SessionOpenRequest): Promise<SessionHandle> {
    if (!request.userId) {
      throw new EngineError('PROTOCOL_ERROR', 'userId 必填', false);
    }
    // 24 批语义：显式 sessionId 恒为平台 sid（NATS subject / C7 键 / cwd 段）；仅当调用方
    // 明确 resume===true（已知引擎磁盘会话）才向桥 open 体透传该 id 走续接；否则 open 体不带
    // sessionId，由桥/dsh 生成引擎会话 id，registry 维护 平台 sid→bridgeSessionId 映射
    // （契约 §1：sessionId 缺省则由桥生成）。门户新建 chat-* 会话不得按续接下发（引擎拒收未知 sid）。
    const requestedSid = request.sessionId && request.sessionId.length > 0 ? request.sessionId : undefined;
    const resumeId = request.resume === true ? requestedSid : undefined;
    const sessionId = requestedSid ?? `s-${Math.random().toString(36).slice(2, 10)}`;
    // DP-2 防御纵深（序6-②）：sessionId 将作为 NATS subject 末段（dsh.session.<sessionId>）
    // 与 PG session_binding 主键，必须是不含点号/空白/通配符的单 token。生成态 s-<base36> 恒合法；
    // 续接态 id 来自调用方，在此显式断言，早于桥 open 与 PG upsert（session-binding.ts:130）拦截非法 id，
    // 防止非法 subject 进入事件链。validateSessionId 为 DP-2 单一真相源，不在此重复正则。
    const sidCheck = validateSessionId(sessionId);
    if (!sidCheck.ok) {
      throw new EngineError(
        'PROTOCOL_ERROR',
        `sessionId 非法（${sidCheck.reason}），须为不含点号的单 token：${sessionId}`,
        false,
      );
    }

    const resolved = this.resolver
      ? await this.resolver.resolve({ sessionId, userId: request.userId, affinity: request.labels?.pool })
      : { engineUrl: this.config.baseUrl };

    // B29-I08：主体三元组**只落平台绑定，不下推桥**——桥的 open 契约没有这三个字段（D-1 通道冻结），
    // 下推等于给桥造新契约。这里只做两件事：校验 + 原样挂到返回的 handle 上，供 SessionService
    // 写 session_binding（三元组是「所有者」语义，不是本次调用者）。
    // 校验口径与 shared 的 mock-adapter 一致：principalType 给了就必须带 principalId（反之亦然）；
    // executorId 必须是 R1 §5.6 的四形态逻辑 id（local / pc:<device> / pod:<pod_uid> / butler:<org>）。
    const { principalType, principalId, executorId } = request;
    if (principalType !== undefined && !PRINCIPAL_TYPE_SET.has(principalType)) {
      throw new EngineError('PROTOCOL_ERROR', `principalType 非法（${String(principalType)}）`, false);
    }
    if (principalType !== undefined && (principalId === undefined || principalId === '')) {
      throw new EngineError('PROTOCOL_ERROR', 'principalType 已给出时 principalId 不能为空', false);
    }
    if (principalId !== undefined && principalType === undefined) {
      throw new EngineError('PROTOCOL_ERROR', 'principalId 已给出时 principalType 不能为空', false);
    }
    if (executorId !== undefined && !EXECUTOR_ID_RE.test(executorId)) {
      throw new EngineError(
        'PROTOCOL_ERROR',
        `executorId 非法（${executorId}）：须为 local / pc:<device> / pod:<pod_uid> / butler:<org>`,
        false,
      );
    }

    const metadata = request.metadata ?? {};
    // 工作区目录固定为 <workspaceRoot>/<sessionId>，不依赖调用方 metadata.cwd，防池内复用串文件
    const cwd = `${this.config.workspaceRoot}/${sessionId}`;
    // 预设下推（20 批预设 turn 通道）：会话级 metadata.agentPreset 优先，其次部署级 agentPresetDefault；
    // 两者皆空＝dormant，open body 不含 agentPreset 键（与既有契约逐字一致）。
    // 刻意不传 agentPresetResume：桥侧缺省按新建装载，遇「会话已存在」由桥内 create→resume 回退续接
    // （engine-bridge preset.ts isSessionExistsDetail 路径已覆盖），避免平台侧猜测引擎持久化状态。
    const metaPreset = (metadata as Record<string, unknown>).agentPreset;
    const agentPreset =
      (typeof metaPreset === 'string' ? metaPreset.trim() : '') || (this.config.agentPresetDefault ?? '').trim();
    // B37-I02 决策 B：`SessionOpenRequest.systemPrompt` **明确弃用、本适配器不消费**。
    // 人设（persona）改由 `@deepseek-ai/dsh-persona` 插件行随预设 profile patch 下发
    // （`engine-bridge/src/profile-render.ts`），open body 若再传一份 systemPrompt 就形成
    // 「插件行 / open body」两套真相源，两边漂移时无法判定谁生效。故此处**刻意不写**该键：
    // 见下方 open body，只有 sessionId / resume / cwd / env / agentPreset。
    // system 段仍按每轮 messages 经 `composeInput` 前置进 turn.input（决策 A），不经 open 体。
    let body: { sessionId?: string; session_id?: string; cwd?: string };
    try {
      body = await this.requestJson<{ sessionId?: string; session_id?: string; cwd?: string }>(
        resolved.engineUrl,
        'POST',
        this.config.paths.openSession,
        {
          // 24b：sessionId 恒传平台 sid——桥以其为会话/NATS 事件键（C7 按平台 sid 归键，历史才能按
          // chat-* 重建）；仅显式续接（resumeId 有值）附带 resume:true，桥侧才置 dshSid 走 --session-id。
          sessionId,
          ...(resumeId ? { resume: true } : {}),
          cwd,
          ...(metadata.env ? { env: metadata.env } : {}),
          ...(agentPreset ? { agentPreset } : {}),
        },
      );
    } catch (openError) {
      // BLK-10：resolve 已成功分配实例，但桥 open 非 2xx → best-effort release 恰好一次，
      // 释放失败不覆盖原始 open 错误；registry 未登记（成功才 set），无需回滚条目。
      if (this.resolver) {
        try {
          await this.resolver.release(sessionId);
        } catch (releaseError) {
          this.logger.error(
            `open 会话 ${sessionId} 失败后调度器槽位回收失败：${releaseError instanceof Error ? releaseError.message : String(releaseError)}`,
          );
        }
      }
      throw openError;
    }
    const bridgeSessionId = body.sessionId ?? body.session_id ?? sessionId;

    this.registry.set(sessionId, { engineUrl: resolved.engineUrl, bridgeSessionId });

    return {
      sessionId,
      engineRef: `${resolved.engineUrl}#${bridgeSessionId}`,
      userId: request.userId,
      projectId: request.projectId,
      // 三元组原样回带（未给的键不出现，与 mock-adapter 一致），供写绑定/审计使用。
      ...(principalType !== undefined ? { principalType } : {}),
      ...(principalId !== undefined ? { principalId } : {}),
      ...(executorId !== undefined ? { executorId } : {}),
      status: 'ready',
      createdAt: new Date().toISOString(),
    };
  }

  /**
   * CR-012：平台绑定记录下推桥（契约 §3.3 `POST /v1/sessions/{sid}/bind`）。
   * 条目原样透传（已签名片段 + 派生令牌明文 + requestedTools），桥侧复核验签 / 时效 / 主体 /
   * 白名单 / nonce / 三级交集；明文令牌不落平台记录、不进 patch、不进审计。
   * 内部令牌取自适配器配置（与平台 archive.internalToken 同源注入，不新造鉴权）。
   */
  async bindSession(handle: SessionHandle, principal: string, entries: BindPushEntry[]): Promise<void> {
    const entry = this.registry.get(handle.sessionId);
    if (!entry) {
      throw new EngineError('SESSION_CLOSED', `会话 ${handle.sessionId} 已关闭，无法推送绑定`, false);
    }
    await this.requestJson(
      entry.engineUrl,
      'POST',
      this.config.paths.bind ?? '/v1/sessions/:id/bind',
      { principal, entries },
      entry.bridgeSessionId,
    );
  }

  async closeSession(handle: SessionHandle, _reason = 'client-request'): Promise<void> {
    const entry = this.registry.get(handle.sessionId);
    if (!entry) return; // 幂等：已关闭或从未经本适配器打开

    // CR-003：release 必须进入必执行段——桥 DELETE 成功 / 4xx / 5xx / 不可达 / 超时，
    // 调度器槽位都要回收。先留存 close 原始错误，待 release 尝试结束后原样重抛，
    // 不被 release 失败覆盖；release 在本方法内恰好一次（registry 摘除后重复关闭走幂等空操作）。
    let closeError: unknown;
    try {
      await this.closeBridgeSession(entry);
    } catch (error) {
      closeError = error;
    } finally {
      this.registry.delete(handle.sessionId);
    }

    if (this.resolver) {
      try {
        await this.resolver.release(handle.sessionId);
      } catch (releaseError) {
        // 释放失败不阻断关闭主流程，也不许静默：落 error 日志；审计由 AuditingResolver
        // 包装层记录 scheduler.release failure（static 解析器无实例可回收，空操作）。
        this.logger.error(
          `关闭会话 ${handle.sessionId} 后调度器槽位回收失败：${releaseError instanceof Error ? releaseError.message : String(releaseError)}`,
        );
      }
    }

    if (closeError) throw closeError;
  }

  private async closeBridgeSession(entry: RegistryEntry): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);
    try {
      // 与 streamTurn 同一套 :id 注入：路径必须落到真实 bridgeSessionId，不能残留占位符
      const res = await fetch(
        this.url(entry.engineUrl, this.config.paths.closeSession, entry.bridgeSessionId),
        { method: 'DELETE', headers: { accept: 'application/json', ...this.internalHeaders() }, signal: controller.signal },
      );
      if (res.status === 404) {
        // 幂等：桥内会话已被回收 / 重复关闭，按放行处理，info 留痕，不记失败
        this.logger.log(`桥会话 ${entry.bridgeSessionId} 已不存在（HTTP 404），关闭按幂等放行`);
        return;
      }
      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        // 4xx 为协议/客户端错误，不归 ENGINE_UNAVAILABLE；5xx 视为可重试的桥不可达；上抛由上层记审计 failure
        const code = res.status >= 500 ? 'ENGINE_UNAVAILABLE' : 'PROTOCOL_ERROR';
        throw new EngineError(code, `关闭桥会话失败：HTTP ${res.status}：${detail.slice(0, 200)}`, res.status >= 500);
      }
    } catch (error) {
      if (error instanceof EngineError) throw error;
      throw new EngineError('ENGINE_UNAVAILABLE', `关闭桥会话不可达：${String(error)}`, true);
    } finally {
      clearTimeout(timer);
    }
  }

  async *streamTurn(
    handle: SessionHandle,
    turn: TurnRequest,
    signal?: AbortSignal,
  ): AsyncIterable<EngineEvent> {
    const entry = this.registry.get(handle.sessionId);
    if (!entry) {
      throw new EngineError('SESSION_CLOSED', `会话 ${handle.sessionId} 已关闭`, false);
    }
    if (signal?.aborted) {
      throw new EngineError('CLIENT_ABORTED', '客户端断开连接，轮次已中止', false);
    }

    const turnId = turn.turnId ?? `turn-${Date.now()}`;
    const state = createBridgeStreamState(handle.sessionId, turnId);
    const controller = new AbortController();
    let abortedBy: 'idle' | 'client' | undefined;
    let idleTimer: NodeJS.Timeout | undefined;

    // 外部 signal（facade 客户端断连）→ 转发中止内部 fetch/reader；与空闲超时区分归因。
    const onExternalAbort = (): void => {
      abortedBy = 'client';
      controller.abort(new Error('client-aborted'));
    };
    if (signal) {
      if (signal.aborted) onExternalAbort();
      else signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    // 忙锁：turn 开始置 busy（防止 TTL 回收/draining 抢占）；失败降级不阻断正文流
    await this.resolver?.markBusy(handle.sessionId, true).catch(() => undefined);

    const armIdleTimer = (): void => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        abortedBy = 'idle';
        controller.abort(new Error('idle-timeout'));
      }, this.config.idleTimeoutMs);
      idleTimer.unref?.();
    };

    let res: Response;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const decoder = new TextDecoder();
    let buffer = '';

    // 外层 finally 覆盖所有退出路径：fetch 失败 / HTTP 非 2xx / 断流 / 正常结束，均释放忙锁
    try {
      try {
        armIdleTimer();
        res = await fetch(this.url(entry.engineUrl, this.config.paths.stream, entry.bridgeSessionId), {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/x-ndjson', ...this.internalHeaders() },
          // CR-012：当轮 patch 合成产物（mcp/patch-synth）随 turn 请求下传；无绑定记录时缺省，
          // 桥侧回退静态 base patch（契约 §4.3）。
          body: JSON.stringify({
            input: composeInput(turn),
            stream: true,
            turnId,
            ...(turn.patch ? { patch: turn.patch } : {}),
          }),
          signal: controller.signal,
        });
      } catch (error) {
        throw this.toStreamError(error, 'ENGINE_UNAVAILABLE', abortedBy);
      }

      if (!res.ok || !res.body) {
        const detail = await res.text().catch(() => '');
        throw new EngineError('ENGINE_UNAVAILABLE', `turn 接口返回 HTTP ${res.status}：${detail.slice(0, 200)}`, res.status >= 500);
      }

      reader = res.body.getReader();

      while (true) {
        let read: { done: boolean; value?: Uint8Array };
        try {
          read = await reader.read();
        } catch (error) {
          throw this.toStreamError(error, 'ENGINE_UNAVAILABLE', abortedBy);
        }
        if (read.done) break;
        armIdleTimer();
        buffer += decoder.decode(read.value ?? new Uint8Array(), { stream: true });

        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue; // 心跳空行
          let raw: unknown;
          try {
            raw = JSON.parse(trimmed);
          } catch {
            throw new EngineError('PROTOCOL_ERROR', `无法解析桥事件：${trimmed.slice(0, 120)}`, false);
          }
          const event = normalizeBridgeEvent(raw, state);
          if (event) yield event;
        }
      }

      // 进程退出但未收到 final：按异常退出兜底为 error 事件（不丢失此前已产出的事件）
      if (!state.finished) {
        yield {
          type: 'error',
          sessionId: handle.sessionId,
          turnId,
          code: 'ENGINE_UNAVAILABLE',
          message: '引擎进程退出未输出 final（异常退出或断流）',
          retryable: true,
        };
      }
    } catch (error) {
      // 中止（客户端断连 / 空闲超时）时主动取消 reader，释放底层连接；失败不阻断收尾
      reader?.cancel().catch(() => undefined);
      throw error;
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
      signal?.removeEventListener('abort', onExternalAbort);
      reader?.releaseLock();
      // turn 结束（成功/失败/断开）释放忙锁；失败同样降级，不阻断主流程与上层错误处理
      await this.resolver?.markBusy(handle.sessionId, false).catch(() => undefined);
    }
  }

  private toStreamError(
    error: unknown,
    fallback: 'ENGINE_UNAVAILABLE' | 'STREAM_TIMEOUT',
    abortedBy?: 'idle' | 'client',
  ): EngineError {
    if (error instanceof EngineError) return error;
    if (abortedBy === 'client') {
      return new EngineError('CLIENT_ABORTED', '客户端断开连接，轮次已中止', false);
    }
    if (controllerAborted(error)) {
      return new EngineError('STREAM_TIMEOUT', 'turn 流空闲超时或被中断', true);
    }
    return new EngineError(fallback, `turn 流异常：${String(error)}`, true);
  }

  async executeTool(_handle: SessionHandle, call: { toolCallId: string; name: string; arguments: Record<string, never> }): Promise<ToolCallResult> {
    // 桥内 DSH 自行执行工具，tool_result 随 NDJSON 回流；平台代执行模式不在本适配器启用
    return { toolCallId: call.toolCallId, name: call.name, ok: false, content: 'dsh-bridge 工具由引擎侧自执行' };
  }

  async healthCheck(): Promise<{ ok: boolean; detail?: string; checkedAt: string }> {
    const entry = this.registry.values().next().value as RegistryEntry | undefined;
    const engineUrl = entry?.engineUrl ?? this.config.baseUrl;
    if (!engineUrl) return { ok: false, detail: '未配置 engine.baseUrl', checkedAt: new Date().toISOString() };
    try {
      const res = await fetch(new URL('healthz', engineUrl.endsWith('/') ? engineUrl : `${engineUrl}/`).toString(), {
        signal: AbortSignal.timeout(this.config.timeoutMs),
      });
      return { ok: res.ok, detail: res.ok ? 'bridge' : `HTTP ${res.status}`, checkedAt: new Date().toISOString() };
    } catch (error) {
      return { ok: false, detail: String(error), checkedAt: new Date().toISOString() };
    }
  }
}

function controllerAborted(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.message === 'idle-timeout');
}
