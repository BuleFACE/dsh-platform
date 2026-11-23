/**
 * dsh-plugin-agent-memory —— 记忆与反思单插件（设计 §2 包形态）。
 *
 * 一个 npm 包、一个注册点；两个阶段模块各自独立开关：
 *   - prestep  → `agent/pre-step`（推理前召回编排）
 *   - reflect  → `agent/turn-stopping`（回答后反思沉淀）
 *
 * 导出契约（对齐 F §Q2 实测面）：`name` / `inject` / `Config` / `apply(ctx, config)`。
 */
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, standardValidate } from "./shared/config/index.js";
import { CONFIG_SCHEMA } from "./shared/config/schema.js";
import { registerPrestep } from "./stages/prestep/index.js";
import { registerReflect } from "./stages/reflect/index.js";

const PACKAGE_DIR = dirname(dirname(fileURLToPath(import.meta.url)));

/** 插件名（与 package.json `name` 一致；loader 按 patch 行 `name` 导入模块，D1）。 */
export const name = "@dsh/dsh-plugin-agent-memory";

/**
 * llm = 裁判/抽取调用；tools = MemoryPort 工具代调通路；systemPrompt = 记忆上下文动态投影。
 * D8：prestep 经 `ctx.systemPrompt.context(...)` 注入，服务必须在 inject 中声明，
 * 否则宿主解析不到该服务属性，`agent.inject` 兜底也不可达。
 */
export const inject = ["llm", "tools", "systemPrompt"];

/**
 * 配置 schema 描述（§3.2 冻结键表）。
 * 运行期由本包 `shared/config` 执行深合并 + 校验 + 冻结；非法键/越界值/非法枚举
 * 在 apply 启动期 fail-fast（§3.3）。
 *
 * D2：宿主 cordis `resolveConfig` 要求 Standard Schema v1 契约 ——
 * `Config["~standard"].validate(config)` **同步**返回 `{value}` 或 `{issues}`，
 * 不允许 Promise；校验失败由宿主抛 ValidationError，启动 fail-fast。
 */
export const Config = Object.freeze({
  ...CONFIG_SCHEMA,
  "~standard": Object.freeze({
    version: 1,
    vendor: "dsh",
    validate: standardValidate,
  }),
});

/**
 * Cordis 激活入口。
 * @param {object} ctx
 * @param {Record<string,unknown>} config
 */
export function apply(ctx, config) {
  const patch = config ?? {};

  // 启动期 fail-fast：schema 非法直接抛错（必需插件激活失败 → 进程非 0 退出，F §Q7）
  loadConfig(patch, {});

  if (patch.enabled === false) return;

  const paths = { packageDir: PACKAGE_DIR };
  if (patch.stages?.prestep?.enabled !== false) {
    registerPrestep(ctx, { patchConfig: patch, paths });
  }
  if (patch.stages?.reflect?.enabled !== false) {
    registerReflect(ctx, { patchConfig: patch, paths });
  }
}

export { PACKAGE_DIR };
