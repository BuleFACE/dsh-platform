/**
 * B33-I08 · REST 命令化门面控制器（框架无关，node 薄壳见 `createCommandsNodeHandler`）。
 *
 * 职责边界（启动提示词 §二①）：门面只做翻译——
 *   解析 HTTP 入参 → 组命令信封 → 发布到 `DSH_COMMANDS`（`dsh.cmd.>`）→ 回 `202 + commandId`；
 *   查询时只读 `dsh_command_state` KV → 按视图返回。
 * **不做**：不直连 engine-bridge、不内嵌业务逻辑、不订阅结果主题、不判幂等、不维护状态机。
 *
 * 鉴权（§二②）：只调注入的 `resolvePrincipal`；本文件不出现 token 比对 / `authorization` 头解析。
 * 鉴权顺序（2026-12-09 裁决）：**先鉴权、后判 flag**——未授权一律 401，不泄露任何 flag 状态；
 * 已授权且 flag off、(orgId, sessionId) 未命中白名单 → 404 `COMMAND_BUS_DISABLED`。
 * orgId 入口校验（B33-F1）：鉴权之后、`busActive()` 之前，非法形态 400 `INVALID_ARGUMENT`，不发布。
 * legacy 交回（B33-F7 / 契约 §十三 C8）：鉴权之后、orgId 校验与 flag/名单判定之前；
 * legacy sid 只受鉴权约束，不参与命令面 flag/名单判定，随 legacy 通道下线一并收回。
 *
 * 路由现状锚点（G-3 F1/F3）：
 * - `POST /v1/sessions` 现状 404，本单**不造**该路由；真实建会话入口是 `POST /internal/sessions`；
 * - 查询数据源只能是 `dsh_command_state`，不读会话台账。
 */

import { Buffer } from 'node:buffer';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { isUlid } from '@dsh/shared';

import { busActive, type CommandBusConfig } from './config.js';
import {
  buildTurnEnvelope,
  commandSubject,
  CommandEnvelopeError,
  type CommandEnvelope,
} from './envelope.js';
import { isValidOrgId } from './org-id.js';
import {
  resolveCommandPrincipal,
  type PrincipalAuthResult,
  type PrincipalTokenProvider,
} from './principal.js';
import {
  acceptedCommandView,
  InMemoryPublishedCommandRegistry,
  toCommandView,
  type CommandPublisher,
  type CommandStateStore,
  type PublishedCommandRegistry,
} from './store.js';

export const COMMANDS_TURNS_PATH_RE = /^\/v1\/sessions\/([^/]+)\/turns$/;
export const COMMANDS_QUERY_PATH_RE = /^\/v1\/commands\/([^/]+)$/;

/**
 * 命令面可单段切分的 sid 字符集（base32 字母表不含 0/1/8/9；四段主题下 sid 必须可单段切分）。
 * `.` / `:` 属 legacy 同步通道，不进命令面。
 */
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
/** 含 `.` 或 `:` 的 sid：交回既有 legacy 路由，本门面不拦截、不报错、不发命令流。 */
const SESSION_ID_LEGACY_RE = /[.:]/;

/**
 * turns body `kind` 闭集 → 信封 `verb` 一一对应（契约 §7.1）：
 * `turn→turn`、`close→close`、`cancel→cancel`；`resume` 不走本端点（既有 `/v1/sessions/{id}/resume` 链路）。
 * 本批门面只装配 `turn`；`close` / `cancel` 命令入口留 TODO（后续批次），收到即 400，不发布。
 */
const COMMAND_KIND_VERB = {
  turn: 'turn',
  close: 'close',
  cancel: 'cancel',
} as const;

type CommandKind = keyof typeof COMMAND_KIND_VERB;

/** 一条信封 / 命令体几百字节，16KB 已宽松。 */
export const COMMANDS_MAX_BODY_BYTES = 16 * 1024;

export interface CommandsHttpRequest {
  method: string;
  path: string;
  headers: Record<string, string | undefined>;
  body?: string;
}

export interface CommandsHttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

/** `handled:false` = 本门面不接管该请求，交回既有通道（middleware `next()`）。 */
export type CommandsControllerResult =
  | { handled: true; response: CommandsHttpResponse }
  | { handled: false };

/** orgId 头/体冲突审计条目（结构化日志，契约 §7.1；冲突以头为准）。 */
export interface CommandsOrgIdConflictAudit {
  event: 'commands.org_id_conflict';
  headerOrgId: string;
  bodyOrgId: string;
  sessionId: string;
}

export interface CommandsControllerOptions {
  config: CommandBusConfig;
  /** principal 解析端口（生产包 `resolveCommandPrincipal`；测试注入替身）。 */
  resolvePrincipal: (headers: Record<string, string | undefined>) => PrincipalAuthResult;
  publisher: CommandPublisher;
  store: CommandStateStore;
  now?: () => Date;
  newCommandId?: () => string;
  maxBodyBytes?: number;
  /** 审计落口（默认不记录；模块装配接结构化日志）。 */
  audit?: (entry: CommandsOrgIdConflictAudit) => void;
  /** 已发布命令台账（已发布未消费窗口的 accepted 视图判定；测试可注入替身，缺省进程内内存实现）。 */
  published?: PublishedCommandRegistry;
}

function jsonResponse(status: number, payload: unknown): CommandsHttpResponse {
  return {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify(payload),
  };
}

function commandsError(
  status: number,
  code: string,
  message: string,
  details?: Record<string, unknown>,
): CommandsHttpResponse {
  return jsonResponse(status, { error: { code, message, ...(details === undefined ? {} : { details }) } });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export class CommandsController {
  readonly maxBodyBytes: number;
  private readonly now: () => Date;
  private readonly published: PublishedCommandRegistry;

  constructor(private readonly options: CommandsControllerOptions) {
    this.maxBodyBytes = options.maxBodyBytes ?? COMMANDS_MAX_BODY_BYTES;
    this.now = options.now ?? (() => new Date());
    this.published = options.published ?? new InMemoryPublishedCommandRegistry();
  }

  async handleHttp(request: CommandsHttpRequest): Promise<CommandsControllerResult> {
    const clean = (request.path.split('?')[0] ?? '').replace(/\/+$/, '');

    const turnsMatch = COMMANDS_TURNS_PATH_RE.exec(clean);
    if (turnsMatch !== null) {
      if (request.method.toUpperCase() !== 'POST') {
        return { handled: true, response: commandsError(404, 'NOT_FOUND', `仅支持 POST ${clean}`) };
      }
      return this.handleTurns(request, turnsMatch[1] ?? '');
    }

    const queryMatch = COMMANDS_QUERY_PATH_RE.exec(clean);
    if (queryMatch !== null) {
      if (request.method.toUpperCase() !== 'GET') {
        return { handled: true, response: commandsError(404, 'NOT_FOUND', `仅支持 GET ${clean}`) };
      }
      return this.handleQuery(request, queryMatch[1] ?? '');
    }

    return { handled: false };
  }

  /** `POST /v1/sessions/{sid}/turns`：组信封 → publish → 202 + commandId。 */
  private async handleTurns(
    request: CommandsHttpRequest,
    sessionId: string,
  ): Promise<CommandsControllerResult> {
    const { config, resolvePrincipal, publisher, audit } = this.options;

    // body 先解析出 orgId（白名单判定维度之一）；解析失败不影响后续判定。
    const parsedBody = this.parseBody(request.body);
    const bodyRecord = parsedBody.ok && isPlainRecord(parsedBody.value) ? parsedBody.value : {};
    const headerOrgId = asString(request.headers['x-org-id']) ?? '';
    const bodyOrgId = asString(bodyRecord.orgId) ?? '';
    // 头优先取值；头/体不一致时以头为准，并落一条结构化审计（契约 §7.1）。
    const orgId = headerOrgId !== '' ? headerOrgId : bodyOrgId;
    if (headerOrgId !== '' && bodyOrgId !== '' && headerOrgId !== bodyOrgId) {
      audit?.({ event: 'commands.org_id_conflict', headerOrgId, bodyOrgId, sessionId });
    }

    // 鉴权先于 flag 判定：未授权一律 401，不泄露任何 flag / 白名单状态。
    const auth: PrincipalAuthResult = resolvePrincipal(request.headers);
    if (!auth.ok) {
      return { handled: true, response: commandsError(auth.status, auth.code, auth.message) };
    }

    // 含 `.`/`:` 的 sid 属 legacy 同步通道：交回既有路由，本门面不拦截、不报错、不发命令流。
    // 只受鉴权约束，不参与命令面 flag/名单判定（契约 §十三 C8；随 legacy 通道下线一并收回）。
    if (SESSION_ID_LEGACY_RE.test(sessionId)) {
      return { handled: false };
    }

    // orgId 入口校验（B33-F1）：鉴权之后、flag/白名单判定之前；与消费侧同形。
    // legacy 已在上方交回，不走本校验；命令面（非 legacy sid）非法形态直接 400，
    // 不拼命令主题、不发布、不回 202。
    if (!isValidOrgId(orgId)) {
      return {
        handled: true,
        response: commandsError(400, 'INVALID_ARGUMENT', 'orgId 非法（须为 2–32 位小写字母/数字/连字符）', {
          field: 'orgId',
        }),
      };
    }

    // 已授权但 off 且 (orgId, sessionId) 未命中白名单 → 404 DISABLED。
    if (!busActive(config, orgId, sessionId)) {
      return { handled: true, response: commandsError(404, 'COMMAND_BUS_DISABLED', '命令面未启用') };
    }

    if (!SESSION_ID_PATTERN.test(sessionId)) {
      return {
        handled: true,
        response: commandsError(400, 'INVALID_ARGUMENT', 'sessionId 非法', { field: 'sessionId' }),
      };
    }

    if (!parsedBody.ok) {
      return { handled: true, response: commandsError(400, 'INVALID_ARGUMENT', 'body 不是合法 JSON', { field: 'body' }) };
    }
    if (!isPlainRecord(parsedBody.value)) {
      return { handled: true, response: commandsError(400, 'INVALID_ARGUMENT', 'body 必须是对象', { field: 'body' }) };
    }

    // 门面前置校验：body `kind` 必填且落在闭集（turn/close/cancel）；缺 / 非法 / 未开放 verb 一律 400，不得发布。
    const rawKind = bodyRecord.kind;
    if (typeof rawKind !== 'string' || rawKind === '') {
      return {
        handled: true,
        response: commandsError(400, 'INVALID_ARGUMENT', 'body 缺少 kind 字段', { field: 'kind' }),
      };
    }
    const kind = rawKind as CommandKind;
    if (!(kind in COMMAND_KIND_VERB)) {
      return {
        handled: true,
        response: commandsError(400, 'INVALID_ARGUMENT', `kind 不在闭集: ${rawKind}`, { field: 'kind', allowed: Object.keys(COMMAND_KIND_VERB) }),
      };
    }
    if (kind !== 'turn') {
      return {
        handled: true,
        response: commandsError(400, 'INVALID_ARGUMENT', `${kind} 命令入口尚未开放（留后续批次）`, {
          field: 'kind',
          code: 'VERB_NOT_OPEN',
        }),
      };
    }

    const input = asString(bodyRecord.input);
    const presetId = asString(bodyRecord.presetId);
    const traceId =
      asString(request.headers['x-request-id']) ?? asString(bodyRecord.traceId);
    const deadlineMs = this.parseDeadlineMs(bodyRecord.deadlineMs);
    if (deadlineMs === 'invalid') {
      return {
        handled: true,
        response: commandsError(400, 'INVALID_ARGUMENT', 'deadlineMs 必须是正整数', { field: 'deadlineMs' }),
      };
    }

    let envelope: CommandEnvelope;
    try {
      envelope = buildTurnEnvelope({
        sessionId,
        principal: auth.principal,
        ...(input === undefined ? {} : { input }),
        ...(presetId === undefined ? {} : { presetId }),
        ...(deadlineMs === undefined ? {} : { deadlineMs }),
        ...(traceId === undefined ? {} : { traceId }),
        now: this.now(),
        ...(this.options.newCommandId === undefined ? {} : { newCommandId: this.options.newCommandId }),
      });
    } catch (error) {
      if (error instanceof CommandEnvelopeError) {
        return {
          handled: true,
          response: commandsError(400, 'INVALID_ARGUMENT', '命令信封不合法', {
            reason: error.issues,
          }),
        };
      }
      throw error;
    }

    const subject = commandSubject(orgId, sessionId, envelope.verb);
    try {
      await publisher.publish(subject, envelope, envelope.commandId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        handled: true,
        response: commandsError(503, 'UPSTREAM_UNAVAILABLE', '命令发布失败，稍后重试', { detail: message }),
      };
    }
    this.published.markPublished(envelope.commandId);

    return {
      handled: true,
      response: jsonResponse(202, { commandId: envelope.commandId }),
    };
  }

  /** `GET /v1/commands/{id}`：只读 `dsh_command_state` KV 返回状态视图。 */
  private async handleQuery(
    request: CommandsHttpRequest,
    commandId: string,
  ): Promise<CommandsControllerResult> {
    const { config, resolvePrincipal, store } = this.options;

    // 鉴权先于 flag 判定：未授权一律 401，不泄露 flag 状态。
    const auth: PrincipalAuthResult = resolvePrincipal(request.headers);
    if (!auth.ok) {
      return { handled: true, response: commandsError(auth.status, auth.code, auth.message) };
    }

    // 契约 §7.1：已授权但 off → 查询端点 404（未启用）；白名单只灰度 turns 路由，查询不带 org/sid 维度。
    if (config.flag !== 'on') {
      return {
        handled: true,
        response: commandsError(404, 'COMMAND_BUS_DISABLED', '命令面未启用'),
      };
    }

    // commandId 为 ULID（26 位 Crockford Base32）；非法形态 400，合法但未命中再走 404。
    if (!isUlid(commandId)) {
      return {
        handled: true,
        response: commandsError(400, 'INVALID_ARGUMENT', 'commandId 非法（须为 26 位 ULID）', { field: 'commandId' }),
      };
    }

    let record;
    try {
      record = await store.get(commandId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        handled: true,
        response: commandsError(503, 'UPSTREAM_UNAVAILABLE', '命令状态读取失败，稍后重试', { detail: message }),
      };
    }
    if (record === null) {
      // 已发布未消费窗口：KV 记录尚未落地，台账确认命令确已发布 → accepted 视图兜底；
      // 台账无记录（不存在 / 已过在途窗口）→ 404。门面不写状态、不补造 resultRef.lastSequence。
      if (!this.published.isPublished(commandId)) {
        return {
          handled: true,
          response: commandsError(404, 'COMMAND_NOT_FOUND', `命令不存在或已过期: ${commandId}`),
        };
      }
      return { handled: true, response: jsonResponse(200, acceptedCommandView(commandId)) };
    }

    return { handled: true, response: jsonResponse(200, toCommandView(commandId, record)) };
  }

  private parseBody(raw: string | undefined): { ok: boolean; value: unknown } {
    if (raw === undefined || raw.trim() === '') return { ok: true, value: {} };
    try {
      return { ok: true, value: JSON.parse(raw) };
    } catch {
      return { ok: false, value: null };
    }
  }

  private parseDeadlineMs(value: unknown): number | undefined | 'invalid' {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) return 'invalid';
    return value;
  }
}

/* ───────────────────────────── node 薄壳 ───────────────────────────── */

async function readBody(req: IncomingMessage, limit: number): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buf.length;
    if (size > limit) return null;
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * 取请求体（与 events 薄壳同一把尺子）：`req.body` 已被 express.json 解析就直接用
 * （对象 `JSON.stringify`、字符串原样）；`undefined` 才读原始流。
 */
async function readCommandsBody(req: IncomingMessage, limit: number): Promise<string | null> {
  const parsed = (req as IncomingMessage & { body?: unknown }).body;
  if (parsed === undefined) return readBody(req, limit);
  const text = typeof parsed === 'string' ? parsed : JSON.stringify(parsed);
  return Buffer.byteLength(text, 'utf8') > limit ? null : text;
}

export function createCommandsNodeHandler(
  controller: CommandsController,
): (req: IncomingMessage, res: ServerResponse, next: (error?: unknown) => void) => void {
  return (req, res, next) => {
    void (async () => {
      const body = await readCommandsBody(req, controller.maxBodyBytes);
      if (body === null) {
        const error = commandsError(400, 'INVALID_ARGUMENT', `body 超过上限 ${controller.maxBodyBytes} 字节`);
        res.statusCode = error.status;
        for (const [key, value] of Object.entries(error.headers)) res.setHeader(key, value);
        res.end(error.body);
        return;
      }
      const headers: Record<string, string | undefined> = {};
      for (const [key, value] of Object.entries(req.headers)) {
        if (value === undefined) continue;
        headers[key] = Array.isArray(value) ? value.join(',') : value;
      }
      const result = await controller.handleHttp({
        method: req.method ?? 'GET',
        path: req.url ?? '/',
        headers,
        body,
      });
      if (!result.handled) {
        next();
        return;
      }
      res.statusCode = result.response.status;
      for (const [key, value] of Object.entries(result.response.headers)) res.setHeader(key, value);
      res.end(result.response.body);
    })();
  };
}

/** 生产装配用：把令牌提供者 principal 解析包成控制器端口。 */
export function commandPrincipalResolver(provider: PrincipalTokenProvider): (
  headers: Record<string, string | undefined>,
) => PrincipalAuthResult {
  return (headers) => resolveCommandPrincipal(headers, provider);
}
