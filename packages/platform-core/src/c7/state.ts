import { sanitizeAgUiText, type CanonicalEventEnvelope } from '@dsh/shared';
import type {
  C7ArtifactState,
  C7PendingInterrupt,
  C7RunStatus,
  C7SessionState,
  C7SubagentState,
} from './c7.types.js';

const MAX_PENDING_INTERRUPTS = 64;
const MAX_SUBAGENTS = 128;
const MAX_ARTIFACTS = 128;

function payloadOf(event: CanonicalEventEnvelope): Record<string, unknown> {
  return event.payloadInline ?? {};
}

function stringField(payload: Record<string, unknown>, key: string): string | undefined {
  const value = payload[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function sanitized(value: string | undefined, maxChars = 2_048): string | undefined {
  return value === undefined ? undefined : sanitizeAgUiText(value, maxChars);
}

function interruptFrom(value: unknown): C7PendingInterrupt | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const interruptId = stringField(record, 'id') ?? stringField(record, 'interruptId');
  if (interruptId === undefined) return undefined;
  const reason = sanitized(stringField(record, 'reason'), 256) ?? 'approval_required';
  const message = sanitized(stringField(record, 'message'), 2_048) ?? reason;
  const toolCallId = sanitized(stringField(record, 'toolCallId'), 256);
  const expiresAt = sanitized(stringField(record, 'expiresAt'), 64);
  return {
    interruptId,
    reason,
    message,
    ...(toolCallId !== undefined ? { toolCallId } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
}

const MAX_TERMINAL_RUNS = 512;
const TERMINAL_EVENT_TYPES = new Set<CanonicalEventEnvelope['type']>([
  'run.finished',
  'run.error',
  'approval.requested',
]);

export interface C7TerminalConflict {
  runId: string;
  existingStatus: C7RunStatus;
  incomingType: CanonicalEventEnvelope['type'];
}

export interface C7StateApplyResult {
  /** 同一 run 的第二个终态：first terminal wins，由 store 标记 resync/conflict。 */
  terminalConflict?: C7TerminalConflict;
  /** shared projector 已因 first terminal 丢弃的后续事件。 */
  ignoredAfterTerminal?: boolean;
}

/**
 * 从 canonical 事件累积用户可见 snapshot 状态。
 * 这里不读取 org/principal/trace/usage/cost，也不保留原始 payload。
 *
 * 终态语义与 shared `AgUiEventProjector` 对齐：
 * - run.finished / run.error 决定 run 的终态结果；
 * - approval.requested 是 AG-UI interrupt 终态；
 * - run.cancel.requested / run.cancel.accepted 只是取消过程事件，不是终态。
 * 第一个终态生效，后到的终态不覆盖状态，只产生 conflict 供 store resync。
 */
export class C7StateAccumulator {
  private activeRunId: string | undefined;
  private runStatus: C7RunStatus = 'idle';
  private readonly pending = new Map<string, C7PendingInterrupt>();
  private readonly subagents = new Map<string, C7SubagentState>();
  private readonly artifacts = new Map<string, C7ArtifactState>();
  private readonly startedRuns = new Set<string>();
  private readonly terminalRuns = new Map<
    string,
    { status: C7RunStatus; type: CanonicalEventEnvelope['type'] }
  >();

  apply(event: CanonicalEventEnvelope): C7StateApplyResult {
    const payload = payloadOf(event);
    const existingTerminal = this.terminalRuns.get(event.runId);
    if (existingTerminal !== undefined) {
      // approval.resolved 不改变 run 终态，但必须清理用户可见 pending interrupt；
      // projector 会丢弃该事件，snapshot 仍应反映“已处理”。
      if (event.type === 'approval.resolved') {
        this.removeInterrupt(payload);
        return {};
      }
      if (TERMINAL_EVENT_TYPES.has(event.type)) {
        return {
          terminalConflict: {
            runId: event.runId,
            existingStatus: existingTerminal.status,
            incomingType: event.type,
          },
        };
      }
      return { ignoredAfterTerminal: true };
    }

    switch (event.type) {
      case 'run.started':
        // 与 projector 一致：同一 run 重复 run.started 丢弃。
        if (this.startedRuns.has(event.runId)) return { ignoredAfterTerminal: true };
        this.startedRuns.add(event.runId);
        this.trimSet(this.startedRuns, MAX_TERMINAL_RUNS);
        this.activeRunId = event.runId;
        this.runStatus = 'running';
        this.pending.clear();
        // P2-15：跨 run 残留会误导用户；新 run 开始即清空。
        this.subagents.clear();
        this.artifacts.clear();
        return {};

      case 'run.finished': {
        const outcome = payload['outcome'];
        const type = typeof outcome === 'object' && outcome !== null && !Array.isArray(outcome)
          ? (outcome as Record<string, unknown>)['type']
          : outcome;
        const status: C7RunStatus =
          type === 'cancelled' ? 'cancelled' : type === 'interrupt' ? 'interrupted' : 'completed';
        this.recordTerminal(event, status);
        if (status === 'interrupted') {
          this.addInterruptsFrom(payload);
        } else {
          this.pending.clear();
        }
        return {};
      }

      case 'run.error':
        this.recordTerminal(event, 'failed');
        this.pending.clear();
        return {};

      case 'run.cancel.requested':
      case 'run.cancel.accepted':
        // 取消过程事件不产生终态；runStatus 由随后唯一的 run.finished
        // (outcome=cancelled) 或 run.error 决定，避免重复取消终态。
        return {};

      case 'approval.requested':
        this.recordTerminal(event, 'interrupted');
        this.addInterruptsFrom(payload);
        return {};

      case 'approval.resolved':
        this.removeInterrupt(payload);
        return {};

      case 'subagent.started': {
        const subagentRunId = event.subagentRunId ?? stringField(payload, 'subagentRunId');
        if (subagentRunId === undefined) break;
        const name = sanitized(stringField(payload, 'name'), 256) ?? `subagent-${subagentRunId}`;
        this.subagents.set(subagentRunId, { subagentRunId, name, status: 'running' });
        this.trimMap(this.subagents, MAX_SUBAGENTS);
        break;
      }

      case 'subagent.completed': {
        const subagentRunId = event.subagentRunId ?? stringField(payload, 'subagentRunId');
        if (subagentRunId === undefined) break;
        const status = stringField(payload, 'status') ?? stringField(payload, 'outcome');
        const normalized: C7SubagentState['status'] =
          status === 'failed' || status === 'error'
            ? 'failed'
            : status === 'suspended'
              ? 'suspended'
              : 'completed';
        const existing = this.subagents.get(subagentRunId);
        this.subagents.set(subagentRunId, {
          subagentRunId,
          name: existing?.name ?? `subagent-${subagentRunId}`,
          status: normalized,
        });
        break;
      }

      case 'artifact.created': {
        const artifactId = stringField(payload, 'artifactId');
        if (artifactId === undefined) break;
        const ref = sanitized(stringField(payload, 'artifactRef') ?? stringField(payload, 'ref'), 2_048);
        const hash = sanitized(stringField(payload, 'hash'), 256);
        this.artifacts.set(artifactId, {
          artifactId,
          status: 'created',
          ...(ref !== undefined ? { ref } : {}),
          ...(hash !== undefined ? { hash } : {}),
        });
        this.trimMap(this.artifacts, MAX_ARTIFACTS);
        break;
      }

      default:
        break;
    }
    return {};
  }

  snapshot(toolCalls: boolean): C7SessionState {
    return {
      ...(this.activeRunId !== undefined ? { activeRunId: this.activeRunId } : {}),
      runStatus: this.runStatus,
      pendingInterrupts: Array.from(this.pending.values()).map((item) => ({ ...item })),
      subagents: Array.from(this.subagents.values()).map((item) => ({ ...item })),
      artifacts: Array.from(this.artifacts.values()).map((item) => ({ ...item })),
      capabilities: {
        agui: true,
        streaming: true,
        // P2-14：只有配置了允许工具时才声明支持 toolCalls。
        toolCalls,
        // thinking 永远不进入 C7 用户可见投影；resume 未实现，禁止伪装。
        thinkingEvents: false,
        resume: false,
      },
    };
  }

  private recordTerminal(event: CanonicalEventEnvelope, status: C7RunStatus): void {
    this.terminalRuns.set(event.runId, { status, type: event.type });
    this.trimMap(this.terminalRuns, MAX_TERMINAL_RUNS);
    // 旧 run 的终态不能覆盖当前新 run 的 runStatus。
    if (this.activeRunId === undefined || this.activeRunId === event.runId) {
      this.runStatus = status;
      this.activeRunId = undefined;
    }
  }

  private removeInterrupt(payload: Record<string, unknown>): void {
    const id = stringField(payload, 'interruptId') ?? stringField(payload, 'id');
    if (id !== undefined) this.pending.delete(id);
  }

  private addInterruptsFrom(payload: Record<string, unknown>): void {
    const outcome = payload['outcome'];
    const outcomeInterrupts =
      typeof outcome === 'object' && outcome !== null && !Array.isArray(outcome)
        ? (outcome as Record<string, unknown>)['interrupts']
        : undefined;
    const raw = Array.isArray(payload['interrupts'])
      ? payload['interrupts']
      : Array.isArray(outcomeInterrupts)
        ? outcomeInterrupts
        : [];
    for (const item of raw) {
      const interrupt = interruptFrom(item);
      if (interrupt !== undefined) this.pending.set(interrupt.interruptId, interrupt);
    }
    while (this.pending.size > MAX_PENDING_INTERRUPTS) {
      const oldest = this.pending.keys().next().value;
      if (typeof oldest !== 'string') break;
      this.pending.delete(oldest);
    }
  }

  private trimMap<T>(map: Map<string, T>, max: number): void {
    while (map.size > max) {
      const oldest = map.keys().next().value;
      if (typeof oldest !== 'string') break;
      map.delete(oldest);
    }
  }

  private trimSet(set: Set<string>, max: number): void {
    while (set.size > max) {
      const oldest = set.values().next().value;
      if (typeof oldest !== 'string') break;
      set.delete(oldest);
    }
  }
}
