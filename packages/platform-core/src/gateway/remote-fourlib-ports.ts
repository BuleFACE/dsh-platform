/**
 * 四库远端端口适配器（knowledge / rule / param）。
 *
 * 与 `fourlib-ports.ts` 的本地端口保持同一组接口；远端条目已经由服务端跨层合并，
 * 端口只做契约校验与 DTO 映射，不重复本地 merge（避免二次合并改变 active 语义）。
 */
import type { MergedEntry, ResolvedParam, ScopeContext } from '../fourlib/fourlib.types.js';
import type { KnowledgePort, ParamPort, RulePort } from './ports.js';
import { RemoteFourLibClient } from './remote-fourlib-client.js';

export class RemoteKnowledgePort implements KnowledgePort {
  constructor(private readonly client: RemoteFourLibClient) {}

  list(ctx: ScopeContext): Promise<MergedEntry[]> {
    return this.client.listEntries(ctx);
  }
}

export class RemoteRulePort implements RulePort {
  constructor(private readonly client: RemoteFourLibClient) {}

  list(ctx: ScopeContext): Promise<MergedEntry[]> {
    return this.client.listEntries(ctx);
  }
}

export class RemoteParamPort implements ParamPort {
  constructor(private readonly client: RemoteFourLibClient) {}

  async resolve(ctx: ScopeContext): Promise<Map<string, ResolvedParam>> {
    const items = await this.client.resolveParams(ctx);
    return new Map(items.map((item) => [item.key, item]));
  }
}
