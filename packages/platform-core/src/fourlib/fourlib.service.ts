/**
 * 四库统一作用域服务（M2.1）。
 *
 * 职责收窄：资源写入/读取、跨层合并、参数解析、模板渲染。
 * 存储底座由 `FourLibProvider` 注入；归属注册表可选注入（BLK-4 / IMP-6）：
 * 注入后，组装侧（merge / resolveParams / render）与写入侧（upsertFor）都先做归属断言，
 * 未注入时保持本地 / mock 形态的既有行为（单测与本地形态使用）。
 */
import type {
  FourLibResource,
  MergedResult,
  ResolvedParam,
  ResourceInput,
  ResourceType,
  ScopeContext,
} from './fourlib.types.js';
import type { FourLibProvider } from './provider.js';
import { mergeResources } from './merge.js';
import { resolveParams } from './params.js';
import { renderTemplate, type RenderOptions, type RenderResult } from './render.js';
import { assertContextOwnership, assertWriteOwnership, type OwnershipRegistry } from './ownership.js';
import type { AssistantOwnership, ProjectOwnership } from './ownership.js';

export interface FourLibServiceOptions {
  ownership?: OwnershipRegistry;
}

export class FourLibService {
  constructor(
    private readonly provider: FourLibProvider,
    private readonly options: FourLibServiceOptions = {},
  ) {}

  /** 原始落库入口（provider 层）；正式写入链路走 `upsertFor`，按 ctx 派生并校验归属。 */
  upsert(input: ResourceInput): Promise<FourLibResource> {
    return this.provider.upsert(input);
  }

  /** 写入侧：先按 ctx 校验目标作用域主体与归属，再落库。 */
  async upsertFor(ctx: ScopeContext, input: ResourceInput): Promise<FourLibResource> {
    if (this.options.ownership) {
      await assertWriteOwnership(ctx, input, this.options.ownership);
    }
    return this.provider.upsert(input);
  }

  /** 跨层合并视图：按 user → assistant → project → platform 合并，跨层冲突保留双方并标记 */
  async merge(resourceType: ResourceType, context: ScopeContext): Promise<MergedResult> {
    await this.assertOwned(context);
    return mergeResources(this.provider, resourceType, context);
  }

  /** 参数解析：高优先 scope 覆盖低优先，缺省回退；结果不含上下文外的参数 */
  async resolveParams(context: ScopeContext): Promise<Map<string, ResolvedParam>> {
    await this.assertOwned(context);
    return resolveParams(this.provider, context);
  }

  /** 模板渲染：先按上下文解析参数，再替换 `{{param:key}}` 占位 */
  async render(
    template: string,
    context: ScopeContext,
    options?: RenderOptions,
  ): Promise<RenderResult> {
    await this.assertOwned(context);
    const params = await this.resolveParams(context);
    return renderTemplate(template, params, options);
  }

  private async assertOwned(context: ScopeContext): Promise<void> {
    if (this.options.ownership) {
      await assertContextOwnership(context, this.options.ownership);
    }
  }

  /**
   * 管理端只读台账：全量资源 + 归属关系。
   * 不做上下文归属断言（管理视角跨作用域只读）；不提供任何写操作入口。
   */
  async adminOverview(): Promise<{
    resources: FourLibResource[];
    ownership: { assistants: AssistantOwnership[]; projects: ProjectOwnership[] };
  }> {
    const resources = this.provider.listAll ? await this.provider.listAll() : [];
    if (!this.options.ownership) {
      return { resources, ownership: { assistants: [], projects: [] } };
    }
    const [assistants, projects] = await Promise.all([
      this.options.ownership.listAssistants(),
      this.options.ownership.listProjects(),
    ]);
    return { resources, ownership: { assistants, projects } };
  }
}
