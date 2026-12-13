/**
 * 四库归属模型（BLK-4 / IMP-6）。
 *
 * 关系锚点：
 * - assistant 属于一个 user：`fourlib_assistant_ownership(assistant_id → owner_user_id)`；
 * - project 属于一个 user，可挂在某个 assistant 之下：
 *   `fourlib_project_ownership(project_id → owner_user_id, assistant_id?)`，
 *   `assistant_id` 外键指向 assistant 归属表（SQL 层约束，见 migrations/002）。
 *
 * 校验分两侧：
 * - 组装侧（上下文检索 / 合并 / 参数解析）：`assertContextOwnership` 在读取前断言
 *   ctx 内 assistantId / projectId 属于 ctx.userId（或 ctx 内同属的 assistant）；
 * - 写入侧：`assertWriteOwnership` 在落库前断言目标作用域主体与 ctx 一致且归属成立。
 *
 * 未在归属表登记的主体：PG 持久化实现为 `strict=true`，一律拒绝（不可用“未登记”绕过隔离）；
 * 内存实现为 `strict=false`，仅本地/mock 形态放行未纳管对象，生产装配必须使用 PG 实现。
 * 归属查询接口异步，便于内存实现与 PG 实现双侧对齐。
 *
 * B36-I03 对账兜底：identity 库（`dsh`）与四库（`dsh_fourlib`）跨库、没有本地事务，
 * agent 创建与归属登记之间只能补偿式一致（见 `identity/agents.controller.ts`）。补登记失败
 * 或进程在两步之间中断时，归属表会缺行；本文件在此处给两条兜底路径：
 * - 注册表若提供可选的 `resolveAssistantOwner`（identity 侧反查 owner 的端口），首次组装/写入
 *   assistant 作用域时**自动补登记**后再放行；
 * - 没有该端口（或反查不到主体）→ 抛 `FourLibOwnershipUnregisteredError`，错误码
 *   `FOURLIB_OWNERSHIP_UNREGISTERED` 并带可操作提示，不把“未登记”误报成“不属于你”。
 */
import type { ResourceInput, ScopeContext } from './fourlib.types.js';

export type OwnedSubjectKind = 'assistant' | 'project';

export interface AssistantOwnership {
  assistantId: string;
  userId: string;
}

export interface ProjectOwnership {
  projectId: string;
  userId: string;
  assistantId: string | null;
}

/** 归属校验失败：错误码固定 `FOURLIB_NOT_OWNED`，供端口 / 审计判定。 */
export class FourLibOwnershipError extends Error {
  readonly code: string = 'FOURLIB_NOT_OWNED';

  constructor(
    public readonly reason: string,
    public readonly subject: { kind: OwnedSubjectKind; subjectId: string },
    public readonly ctx: ScopeContext,
  ) {
    super(`fourlib ownership: ${reason}`);
    this.name = 'FourLibOwnershipError';
  }
}

/** 未登记归属（可对账 / 可补登记）的独立错误码：与“登记了但不属于你”区分开。 */
export const FOURLIB_OWNERSHIP_UNREGISTERED = 'FOURLIB_OWNERSHIP_UNREGISTERED';

/**
 * assistant 未登记归属且无法自动补登记时抛出。
 *
 * 为什么单开一个子类而不是复用 `FOURLIB_NOT_OWNED`：两者对调用方的处置完全不同——
 * “不属于你”重试多少次都没用；“未登记”是**可对账修复**的状态（先建 agent / 补登记即可）。
 * 给独立 code 让 HTTP 适配层能回一个可操作提示，而不是把补登记问题伪装成越权。
 */
export class FourLibOwnershipUnregisteredError extends FourLibOwnershipError {
  override readonly code = FOURLIB_OWNERSHIP_UNREGISTERED;

  constructor(
    public readonly assistantId: string,
    ctx: ScopeContext,
    public readonly occasion: '组装' | '写入',
  ) {
    super(
      `assistant ${assistantId} 未登记归属（${occasion}前对账失败）：` +
        `请先通过 POST /v1/agents 创建代理，或调用归属登记接口补登记后重试`,
      { kind: 'assistant', subjectId: assistantId },
      ctx,
    );
    this.name = 'FourLibOwnershipUnregisteredError';
  }
}

export interface OwnershipRegistry {
  /**
   * true = 未登记主体一律拒绝（PG 持久化实现）；false/缺省 = 本地/mock 放行未纳管对象。
   * 生产装配必须为 true，否则“携带未登记 ID”会绕过归属隔离。
   */
  readonly strict?: boolean;
  registerAssistant(userId: string, assistantId: string): Promise<void>;
  registerProject(userId: string, projectId: string, assistantId?: string | null): Promise<void>;
  findAssistant(assistantId: string): Promise<AssistantOwnership | null>;
  findProject(projectId: string): Promise<ProjectOwnership | null>;
  /**
   * 对账兜底端口（可选，B36-I03）：按 assistantId 反查 identity 侧的归属主体。
   *
   * 跨库（`dsh` / `dsh_fourlib`）没有本地事务，agent 创建与归属登记之间可能落下缺行。
   * 装配侧若能把 identity 的 `responsible_id` 查出来，就注入本方法：strict 实现首次遇到
   * 未登记 assistant 时先补登记再放行；不注入则明确按未登记拒绝（见 `FourLibOwnershipUnregisteredError`）。
   * 返回值必须是**权威主体**（不能信任调用方自报），空串 / null 视为查不到。
   */
  resolveAssistantOwner?(assistantId: string): Promise<string | null>;
  /** 管理端只读台账：全量助手归属 */
  listAssistants(): Promise<AssistantOwnership[]>;
  /** 管理端只读台账：全量项目归属 */
  listProjects(): Promise<ProjectOwnership[]>;
}

function trim(value: string | null | undefined): string {
  return (value ?? '').trim();
}

/**
 * 对账兜底（B36-I03）：strict 实现遇到未登记的 assistant 时先尝试补登记，再继续原断言。
 *
 * 只在 `record === null` 且 `registry.strict` 时调用；非 strict（本地/mock）维持既有的
 * “未纳管对象放行”语义，不触发任何写入。
 *
 * 补登记的三道闸：
 * 1. 必须能拿到权威 owner（`resolveAssistantOwner`），查不到 → 可操作错误码；
 * 2. 必须带调用主体 userId，缺主体 → 沿用既有的“缺主体”错误；
 * 3. 权威 owner 必须等于调用主体，否则仍是越权（不能靠补登记把别人的 assistant 认领过来）。
 */
async function reconcileAssistantOwnership(
  ctx: ScopeContext,
  registry: OwnershipRegistry,
  assistantId: string,
  userId: string,
  occasion: '组装' | '写入',
): Promise<void> {
  const resolve = registry.resolveAssistantOwner;
  if (typeof resolve !== 'function') {
    throw new FourLibOwnershipUnregisteredError(assistantId, ctx, occasion);
  }
  const owner = trim(await resolve(assistantId));
  if (owner === '') {
    // 反查不到主体：identity 侧也没有这个 agent，属于“确实未纳管”，给可操作错误码。
    throw new FourLibOwnershipUnregisteredError(assistantId, ctx, occasion);
  }
  if (userId === '') {
    throw new FourLibOwnershipError(
      `assistant ${assistantId} 归属校验缺少调用主体 userId`,
      { kind: 'assistant', subjectId: assistantId },
      ctx,
    );
  }
  if (owner !== userId) {
    throw new FourLibOwnershipError(
      `assistant ${assistantId} 不属于用户 ${userId}`,
      { kind: 'assistant', subjectId: assistantId },
      ctx,
    );
  }
  await registry.registerAssistant(owner, assistantId);
}


/**
 * 组装侧归属断言：ctx 内携带的 assistantId / projectId 必须属于调用主体。
 * - assistant：已登记记录的 owner_user_id 必须等于 ctx.userId；ctx 缺主体直接拒绝；
 *   strict 实现下未登记 → 先走对账兜底（可补登记则放行，否则抛 `FOURLIB_OWNERSHIP_UNREGISTERED`）；
 * - project：已登记记录满足 owner_user_id === ctx.userId，或 assistant_id === ctx.assistantId；
 *   strict 实现下未登记 → 拒绝；
 * - 非 strict（仅本地/mock）未登记主体放行，且日志语义由调用方知悉。
 */
export async function assertContextOwnership(
  ctx: ScopeContext,
  registry: OwnershipRegistry,
): Promise<void> {
  const userId = trim(ctx.userId);
  const assistantId = trim(ctx.assistantId);
  const projectId = trim(ctx.projectId);

  if (assistantId) {
    const record = await registry.findAssistant(assistantId);
    if (!record) {
      if (registry.strict) {
        await reconcileAssistantOwnership(ctx, registry, assistantId, userId, '组装');
      }
    } else {
      if (!userId) {
        throw new FourLibOwnershipError(
          `assistant ${assistantId} 归属校验缺少调用主体 userId`,
          { kind: 'assistant', subjectId: assistantId },
          ctx,
        );
      }
      if (record.userId !== userId) {
        throw new FourLibOwnershipError(
          `assistant ${assistantId} 不属于用户 ${userId}`,
          { kind: 'assistant', subjectId: assistantId },
          ctx,
        );
      }
    }
  }

  if (projectId) {
    const record = await registry.findProject(projectId);
    if (!record) {
      if (registry.strict) {
        throw new FourLibOwnershipError(
          `project ${projectId} 未登记归属，strict 模式拒绝`,
          { kind: 'project', subjectId: projectId },
          ctx,
        );
      }
    } else {
      const ownerMatch = userId !== '' && record.userId === userId;
      const assistantMatch = assistantId !== '' && record.assistantId === assistantId;
      if (!ownerMatch && !assistantMatch) {
        throw new FourLibOwnershipError(
          `project ${projectId} 不属于用户 ${userId || '(无主体)'} / 助手 ${assistantId || '(无)'}`,
          { kind: 'project', subjectId: projectId },
          ctx,
        );
      }
    }
  }
}

/**
 * 写入侧归属断言：目标作用域主体必须与 ctx 一致，且归属成立。
 * - user 层：scopeId 必须等于 ctx.userId；
 * - assistant 层：scopeId 必须等于 ctx.assistantId，且该 assistant 属于 ctx.userId；
 *   strict 实现下未登记 → 先走对账兜底（可补登记则放行，否则抛 `FOURLIB_OWNERSHIP_UNREGISTERED`）；
 * - project 层：scopeId 必须等于 ctx.projectId，且该 project 属于 ctx.userId 或 ctx.assistantId；
 *   strict 实现下未登记 → 拒绝；
 * - platform 层：无主体归属，放行。
 */
export async function assertWriteOwnership(
  ctx: ScopeContext,
  input: ResourceInput,
  registry: OwnershipRegistry,
): Promise<void> {
  const userId = trim(ctx.userId);
  const assistantId = trim(ctx.assistantId);
  const projectId = trim(ctx.projectId);
  const targetId = trim(input.scopeId ?? null);

  if (input.scope === 'user') {
    if (!userId || targetId !== userId) {
      throw new FourLibOwnershipError(
        `user 层写入主体不一致：ctx.userId=${userId || '(无)'} target=${targetId || '(无)'}`,
        { kind: 'project', subjectId: targetId },
        ctx,
      );
    }
    return;
  }

  if (input.scope === 'assistant') {
    if (!assistantId || targetId !== assistantId) {
      throw new FourLibOwnershipError(
        `assistant 层写入主体不一致：ctx.assistantId=${assistantId || '(无)'} target=${targetId || '(无)'}`,
        { kind: 'assistant', subjectId: targetId },
        ctx,
      );
    }
    const record = await registry.findAssistant(assistantId);
    if (!record) {
      if (registry.strict) {
        await reconcileAssistantOwnership(ctx, registry, assistantId, userId, '写入');
      }
    } else if (record.userId !== userId) {
      throw new FourLibOwnershipError(
        `assistant ${assistantId} 不属于用户 ${userId || '(无)'}`,
        { kind: 'assistant', subjectId: assistantId },
        ctx,
      );
    }
    return;
  }

  if (input.scope === 'project') {
    if (!projectId || targetId !== projectId) {
      throw new FourLibOwnershipError(
        `project 层写入主体不一致：ctx.projectId=${projectId || '(无)'} target=${targetId || '(无)'}`,
        { kind: 'project', subjectId: targetId },
        ctx,
      );
    }
    const record = await registry.findProject(projectId);
    if (!record) {
      if (registry.strict) {
        throw new FourLibOwnershipError(
          `project ${projectId} 未登记归属，strict 模式拒绝写入`,
          { kind: 'project', subjectId: projectId },
          ctx,
        );
      }
    } else {
      const ownerMatch = userId !== '' && record.userId === userId;
      const assistantMatch = assistantId !== '' && record.assistantId === assistantId;
      if (!ownerMatch && !assistantMatch) {
        throw new FourLibOwnershipError(
          `project ${projectId} 不属于用户 ${userId || '(无主体)'} / 助手 ${assistantId || '(无)'}`,
          { kind: 'project', subjectId: projectId },
          ctx,
        );
      }
    }
  }
}

/** 内存归属注册表：单测与本地形态使用；PG 实现见 pg-ownership.ts。 */
export class MemoryOwnershipRegistry implements OwnershipRegistry {
  /** 本地/mock 未纳管对象放行；生产装配必须用 PgOwnershipRegistry（strict）。 */
  readonly strict = false;

  private readonly assistants = new Map<string, string>();
  private readonly projects = new Map<string, { userId: string; assistantId: string | null }>();

  async registerAssistant(userId: string, assistantId: string): Promise<void> {
    this.assistants.set(assistantId.trim(), userId.trim());
  }

  async registerProject(userId: string, projectId: string, assistantId?: string | null): Promise<void> {
    this.projects.set(projectId.trim(), {
      userId: userId.trim(),
      assistantId: assistantId ? assistantId.trim() : null,
    });
  }

  async findAssistant(assistantId: string): Promise<AssistantOwnership | null> {
    const userId = this.assistants.get(assistantId.trim());
    return userId ? { assistantId: assistantId.trim(), userId } : null;
  }

  async findProject(projectId: string): Promise<ProjectOwnership | null> {
    const record = this.projects.get(projectId.trim());
    return record ? { projectId: projectId.trim(), ...record } : null;
  }

  async listAssistants(): Promise<AssistantOwnership[]> {
    return [...this.assistants.entries()].map(([assistantId, userId]) => ({ assistantId, userId }));
  }

  async listProjects(): Promise<ProjectOwnership[]> {
    return [...this.projects.entries()].map(([projectId, record]) => ({
      projectId,
      userId: record.userId,
      assistantId: record.assistantId,
    }));
  }
}
