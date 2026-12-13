/**
 * B37-I03a · 四库上下文插件（**平台自带插件**）最小骨架。
 *
 * 定位：仓库内平台自建包，由 `packages/engine-bridge/src/profile-render.ts` 的
 * `PLATFORM_PLUGIN_PACKAGES` 登记表登记，渲染成 profile patch 的 `- insert:` 插件行。
 * 本文件**只有骨架**：不读四库、不注册任何 context 行；四库取数与投影归 I03b。
 *
 * ## 前置结论（B37-I03a 实测判定，I03b 必须按此实现）
 *
 * `ctx.systemPrompt.context({ name, order, text })` 的 `text` **不能异步**，不可返回 Promise：
 *  - 类型即同步：`readonly text: string | ((context: AssembleContext) => string)`
 *    （`@deepseek-ai/dsh-system-prompt` 0.2.3-alpha.3 `lib/types/index.d.ts:96`；
 *     0.3.0-rc.1 同文件 `:97` 同形）。
 *  - 实现即同步：`lib/index.js:403-409` `resolveContext()` 直接 `entry.text(context)`，**无 `await`**；
 *    其唯一调用点 `assemble()`（同文件 `:682`）在同步 `.map()` 里调用；`refreshContext()`（`:564`）同理。
 *  - 返回 Promise 的后果：`AssembledContext.text` 声明为 `string`，后续 `interpolate()` / `.length`
 *    按字符串处理（同文件 `:371-374`）⇒ 该段既不进 runtime-context 快照，也不报错（静默丢失）。
 *
 * ⇒ 结论：**不可异步**。四库取数必须在可 await 的钩子里先完成（如 `agent/pre-step` waterfall，
 *    见 `docs/dsh-plugin-runtime-facts.md` Q3：监听器可 async、逐 Await），
 *    再把结果放内存，让 `text: () => <内存快照>` 同步读取。
 */

/** 插件名（与 profile-render 登记表键、profile patch 行 `name` 一致）。 */
export const name = '@dsh/dsh-plugin-fourlib-context';

/** 依赖的服务：只需 `systemPrompt` 接缝（context 投影）。 */
export const inject: readonly string[] = ['systemPrompt'];

/** 插件配置（骨架期只留占位字段，语义待 I03b 与预设侧共同定案）。 */
export interface FourlibContextConfig {
  /** 总开关，缺省视为启用（真正的开关语义归 I03b）。 */
  enabled?: boolean;
  /** context 行的排序位（落 `systemPrompt.context({ order })`）。 */
  order?: number;
}

/**
 * 骨架入口：**不做任何事**。
 *
 * I03b 在此注册 `ctx.systemPrompt.context({ name: 'fourlib', order, text: () => snapshot })`，
 * 其中 `snapshot` 由 pre-step 钩子异步取四库后写入内存（不得让 `text` 返回 Promise）。
 */
export function apply(_ctx: unknown, _config: FourlibContextConfig = {}): void {
  // 空实现（骨架）。
}
