/**
 * B30-I45a · 管家惰性预设的内置声明位。
 *
 * 定位：三级预设来源的最后一级——`BUTLER_AGENT_PRESET`（显式 ps_）→ `BUTLER_AGENT_PRESET_NAME`（按名）
 * 都没命中时，由 `butler-agent.service.ts` 按本文件声明惰性建一条「管家预设-<orgId>」并立即发布。
 *
 * **B32 切换口径（写死，别在别处另写插件清单 / 人格）**：
 *   - 换真实模型插件、加工具插件：只改下面 `BUTLER_AGENT_PLUGINS` 数组；
 *   - 换管家人格：只改 `BUTLER_AGENT_SYSTEM_PROMPT_TEMPLATE`；
 *   - 装配链路、服务代码、仓储都不再随之改动。
 *
 * 形状口径与 `org/preset-composer.ts` 的归一规则对齐：`systemPrompt` 非空、`model` 取装配侧四级
 * 取值结果（见 `butler-agent.service.ts` 的 model 解析），`plugins[]` 元素为 `{ name, package, config }`，
 * 敏感配置键只允许 `${VAR}` 占位。
 */

/** 惰性预设名前缀：全名 = `管家预设-<orgId>`，配合 `uq_preset_org_name` 幂等。 */
export const BUTLER_AGENT_PRESET_NAME_PREFIX = '管家预设-';

/**
 * 管家基础人格模板：`<orgId>` 由 ensure 惰性建预设时插值。
 * 必须非空——留空串会让真机回放看起来像故障（与 B30 踩过的「无 patch 产物」同类问题）。
 * B32 换人格只改这一句。
 */
export const BUTLER_AGENT_SYSTEM_PROMPT_TEMPLATE = '你是 ${orgId} 组织的管家，负责按组织事件推进任务。';

/** 插件声明位（B32 唯一改动点）。 */
export interface ButlerAgentPluginDeclaration {
  /** 插件在预设内的唯一名称（展示与引用键）。 */
  name: string;
  /** 插件包名（npm 包名或本地包标识；B30 回声 provider 用闭包内绝对路径）。 */
  package: string;
  /** 插件配置；敏感字段只允许 `${VAR}` 变量引用，禁止明文密钥。 */
  config: Record<string, unknown>;
}

/**
 * B30：`local-echo` 回声 provider 占位（闭包内 `llm-echo.mjs`，`config.mode=echo`）。
 * B32：换真实模型插件 / 加工具插件，只改本数组；勿在服务、装配或其他预设里复制这份清单。
 */
export const BUTLER_AGENT_PLUGINS: readonly ButlerAgentPluginDeclaration[] = [
  {
    name: 'local-echo',
    package: '/app/runtime/dsh/plugins/llm-echo.mjs',
    config: { mode: 'echo' },
  },
];

/**
 * 拼一条管家惰性预设 manifest（纯函数，不查库）。
 * `model` 由装配侧四级取值后传入（`BUTLER_AGENT_MODEL` → 部署默认模型 → 回声档 `dsh-echo`；
 * 全空在 `ensureButlerAgent` 即 fail-fast，不落到这里）；两侧皆缺时由服务侧抛
 * `BUTLER_AGENT_MODEL_UNRESOLVED`，不许带空 model 建预设（渲染期会变 `missing-model`）。
 */
export function buildButlerAgentManifest(orgId: string, model: string): Record<string, unknown> {
  const safeOrgId = orgId.trim();
  return {
    systemPrompt: BUTLER_AGENT_SYSTEM_PROMPT_TEMPLATE.replace('${orgId}', safeOrgId),
    model,
    mcp: [],
    plugins: BUTLER_AGENT_PLUGINS.map((plugin) => ({
      name: plugin.name,
      package: plugin.package,
      config: { ...plugin.config },
    })),
  };
}
