/**
 * B33-I08 · 命令信封装配（门面唯一组信封的地方）。
 *
 * 边界（启动提示词 §二①）：门面只做「解析 HTTP 入参 → 组信封 → 发布 → 回 commandId」；
 * 不执行引擎调用、不判命令该不该跑、不算幂等、不维护状态机、不重试、不拼会话上下文
 * （分别在 I06/I07 消费侧与 engine-bridge 执行侧）。
 *
 * 字段真值以冻结 schema 为唯一真相：`docs/design/schemas/b33-command-envelope.v1.json`；
 * `schemaVersion` 首版固定 `1.0`，不许动。
 */

import { generateUlid } from '@dsh/shared';
import { validateCommandEnvelope, type CommandValidationIssue } from './schema-validator.js';
import type { CommandPrincipal } from './principal.js';
import { DEFAULT_DEADLINE_MS } from './config.js';

/** 命令动词闭集（取值与 schema `verb` enum 一致；字段真值在 schema JSON，此处仅作类型镜像）。 */
export type CommandVerb = 'turn' | 'close' | 'resume' | 'cancel';

/** 信封分类：`valid` 带 `payload.dsh`；`degraded` 合法但无 `payload.dsh`；`invalid` 校验不过。 */
export type EnvelopeStatus = 'valid' | 'degraded' | 'invalid';

export interface CommandCaller {
  kind: string;
  id: string;
  scopes?: string[];
}

/** 命令信封（BD36 双层）；字段约束以冻结 schema 为准，本接口不另立字段表。 */
export interface CommandEnvelope {
  commandId: string;
  sessionId: string;
  verb: CommandVerb;
  issuedAt: string;
  producer: string;
  schemaVersion: '1.0';
  domain?: 'business';
  type?: string;
  deadlineMs?: number;
  caller?: CommandCaller;
  traceId?: string;
  payload?: {
    input?: string;
    presetId?: string;
    dsh?: Record<string, unknown>;
    [key: string]: unknown;
  };
}

/** 信封 schema 版本（冻结，破坏性变更才升版）。 */
export const COMMAND_SCHEMA_VERSION = '1.0';
/** 发令组件名（与仓内 canonical 事件信封 producer 词表一致：platform-core）。 */
export const COMMAND_PRODUCER = 'platform-core';
/** 域闭集（B33 冻结为 business）。 */
export const COMMAND_DOMAIN = 'business';

/** 命令主题（契约 §3：`dsh.cmd.<sessionId>.<verb>`）。 */
export function commandSubject(sessionId: string, verb: CommandVerb): string {
  return `dsh.cmd.${sessionId}.${verb}`;
}

/** 信封装配输入（HTTP 入参经控制器归一后传入）。 */
export interface TurnEnvelopeInput {
  sessionId: string;
  principal: CommandPrincipal;
  input?: string;
  presetId?: string;
  deadlineMs?: number;
  traceId?: string;
  /** 签发时刻（测试注入固定值）。 */
  now?: Date;
  /** commandId 生成器（测试注入固定值；缺省 ULID）。 */
  newCommandId?: () => string;
}

/** 信封不合法时抛出；控制器归一为 400 `INVALID_ARGUMENT`。 */
export class CommandEnvelopeError extends Error {
  readonly issues: readonly CommandValidationIssue[];

  constructor(issues: readonly CommandValidationIssue[]) {
    super(`命令信封不合法：${issues.map((i) => `${i.path} ${i.message}`).join('; ')}`);
    this.name = 'CommandEnvelopeError';
    this.issues = issues;
  }
}

/**
 * 组一条 `turn` 命令信封并过冻结 schema 校验；校验不过抛 `CommandEnvelopeError`。
 *
 * 注意：门面不补造 `payload.dsh`（seam 原生 SessionEvent 归桥/worker 侧）；无 `dsh` 的合法
 * 信封按 degraded 显式降级，读侧不猜测、不补造（契约 §4 降级规则 A2）。
 */
export function buildTurnEnvelope(input: TurnEnvelopeInput): CommandEnvelope {
  const commandId = (input.newCommandId ?? (() => generateUlid()))();
  const deadlineMs = input.deadlineMs ?? DEFAULT_DEADLINE_MS;

  const payload: Record<string, unknown> = {};
  if (input.input !== undefined && input.input !== '') payload.input = input.input;
  if (input.presetId !== undefined && input.presetId !== '') payload.presetId = input.presetId;

  const envelope: CommandEnvelope = {
    commandId,
    sessionId: input.sessionId,
    verb: 'turn',
    domain: COMMAND_DOMAIN,
    type: 'command.turn',
    issuedAt: (input.now ?? new Date()).toISOString(),
    deadlineMs,
    producer: COMMAND_PRODUCER,
    caller: {
      kind: input.principal.kind,
      id: input.principal.id,
      ...(input.principal.scopes.length > 0 ? { scopes: [...input.principal.scopes] } : {}),
    },
    schemaVersion: COMMAND_SCHEMA_VERSION,
    ...(input.traceId !== undefined && input.traceId !== '' ? { traceId: input.traceId } : {}),
    ...(Object.keys(payload).length > 0 ? { payload } : {}),
  };

  const result = validateCommandEnvelope(envelope);
  if (!result.ok) throw new CommandEnvelopeError(result.issues);
  return envelope;
}
