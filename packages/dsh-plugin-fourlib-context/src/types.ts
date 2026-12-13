/**
 * 四库视图形状（B37-I03b）。
 *
 * 本包是**平台自带插件**，随引擎进程运行，不 import `@dsh/shared` / `platform-core`
 * （与 `packages/engine-bridge` 同口径：类型在本地复刻平台侧形状，保持包零外部运行时依赖）。
 *
 * 形状源头：`packages/platform-core/src/gateway/context-view.ts` 的 `ContextView`
 * （**合并后**的只读视图：user → assistant → project → platform），以及
 * `packages/platform-core/src/gateway/context-prompt.ts` 的渲染口径。
 * 本包只做「视图 → 文本」投影，不在插件里重做合并、检索、租户谓词。
 *
 * 为什么插件拿不到原始四库行：引擎侧**没有** userId / projectId / orgId（H1：身份不进 env /
 * 命令行，引擎进程里本就取不到），逐层读 `GET /v1/orgs/:orgId/fourlib/resource?scope=user…`
 * 在插件里既拼不出 `scopeId`、也不该把租户谓词搬进引擎。故平台侧必须给一个「按令牌主体
 * 自解析 scope 的**已合并视图**」端点，插件只消费它。契约见 `README.md`。
 */

/** 单条记忆 / 参数：已解析的生效值。 */
export interface FourlibScalarEntry {
  key: string;
  value: string;
}

/**
 * 知识 / 规则条目：`value` 是**生效值**（最高优先级层），`status` 标跨层是否冲突，
 * `scopes` 是该 key 出现过的层（user → assistant → project → platform，仅保留顺序）。
 */
export interface FourlibMergedEntry {
  key: string;
  value: string;
  status: 'unique' | 'conflict';
  scopes: string[];
}

/** 冲突条目：同 key 在多层取值不一致（平台侧不静默覆盖）。 */
export interface FourlibConflictEntry {
  key: string;
  scopes: string[];
}

/**
 * 一轮的四库视图。**每个数组都允许为空**；全空 = 无上下文可注入（渲染空串）。
 * 数组顺序不作为渲染顺序（渲染按 key 升序重排，见 `render.ts`）。
 */
export interface FourlibView {
  memory: FourlibScalarEntry[];
  knowledge: FourlibMergedEntry[];
  rules: FourlibMergedEntry[];
  params: FourlibScalarEntry[];
  conflicts: FourlibConflictEntry[];
}

/** 空视图（降级 / 未取数时注入空串的等价物）。 */
export function emptyView(): FourlibView {
  return { memory: [], knowledge: [], rules: [], params: [], conflicts: [] };
}

/**
 * 视图是否全空（用于「无内容不注入」，与平台侧 `renderContextPrompt` 同口径）。
 * 入参宽容：缺块 / 非对象一律视为空（外部 JSON 残缺不该让渲染抛错）。
 */
export function isViewEmpty(view: Partial<FourlibView> | null | undefined): boolean {
  if (view === null || typeof view !== 'object') return true;
  const size = (list: readonly unknown[] | undefined) => (Array.isArray(list) ? list.length : 0);
  return (
    size(view.memory) === 0 &&
    size(view.knowledge) === 0 &&
    size(view.rules) === 0 &&
    size(view.params) === 0 &&
    size(view.conflicts) === 0
  );
}
