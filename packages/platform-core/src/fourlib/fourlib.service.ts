/**
 * 四库统一作用域服务（M2.1）。
 *
 * 职责收窄：资源写入/读取、跨层合并、参数解析、模板渲染。
 * 不接网关、不做 MCP 令牌、不依赖真实 PG；存储底座由 `FourLibProvider` 注入。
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

export class FourLibService {
  constructor(private readonly provider: FourLibProvider) {}

  upsert(input: ResourceInput): Promise<FourLibResource> {
    return this.provider.upsert(input);
  }

  /** 跨层合并视图：按 user → assistant → project → platform 合并，跨层冲突保留双方并标记 */
  merge(resourceType: ResourceType, context: ScopeContext): Promise<MergedResult> {
    return mergeResources(this.provider, resourceType, context);
  }

  /** 参数解析：高优先 scope 覆盖低优先，缺省回退；结果不含上下文外的参数 */
  resolveParams(context: ScopeContext): Promise<Map<string, ResolvedParam>> {
    return resolveParams(this.provider, context);
  }

  /** 模板渲染：先按上下文解析参数，再替换 `{{param:key}}` 占位 */
  async render(
    template: string,
    context: ScopeContext,
    options?: RenderOptions,
  ): Promise<RenderResult> {
    const params = await this.resolveParams(context);
    return renderTemplate(template, params, options);
  }
}
