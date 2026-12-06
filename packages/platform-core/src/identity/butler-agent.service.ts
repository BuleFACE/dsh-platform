/**
 * B30-I45a · 管家绑 agent 服务（`ensureButlerAgent`）。
 *
 * 定位：管家必须有自己专属的 agent 与预设，**不许再用无预设兜底**。本服务按组织幂等解析出
 * `{ agentId, presetId }`，供 I45b 在打开管家会话之前调用；解析不到一律抛明确错误码，
 * **不返回空 id、不回落裸 profile**。
 *
 * 三级预设来源（判定顺序，前者命中即用）：
 *   1. `BUTLER_AGENT_PRESET`：显式 `ps_` 预设 id；
 *   2. `BUTLER_AGENT_PRESET_NAME`：本组织（含平台通用）下按名查 published 预设；
 *   3. 惰性创建「管家预设-<orgId>」，manifest 取 `./butler-agent.preset.ts` 内置声明，create 后立即 publish
 *      （composer 只吃 published，挂 draft 管家依旧起不来）。
 *
 * 模型四级取值（只在惰性预设 manifest 的 `model` 上生效；前一级命中即用，最后一级 fail-fast）：
 *   1. `config.model`（env `BUTLER_AGENT_MODEL`，显式模型 id）；
 *   2. `config.defaultModel`（部署默认模型，`facade.models[0].id` 口径，非空时）；
 *   3. `config.echoProvider` 为真（`DSH_ECHO_PROVIDER=1`）→ `dsh-echo`（回声测试形态，配 local-echo 插件闭环）；
 *   4. 全空 → 抛 `BUTLER_AGENT_MODEL_UNRESOLVED`，**不在渲染期才变 `missing-model`**。
 *
 * 边界：本文件只做 identity + preset 两仓储之上的编排，不直读 env、不碰 butler 域 / wake-loop / wake-runner；
 * 配置由装配侧归一后经 `config` 传入。
 */

import { PresetNameConflictError, type Preset, type PresetRepository } from '../org/preset.repository.js';
import {
  BUTLER_AGENT_KIND,
  IdentityConflictError,
  type AgentIdentity,
  type IdentityRepository,
} from './identity.repository.js';
import {
  buildButlerAgentManifest,
  BUTLER_AGENT_PRESET_NAME_PREFIX,
} from './butler-agent.preset.js';

/* ───────────────────────────── 错误码 ───────────────────────────── */

export const BUTLER_AGENT_PRESET_NOT_FOUND = 'BUTLER_AGENT_PRESET_NOT_FOUND';
export const BUTLER_AGENT_PRESET_INVALID = 'BUTLER_AGENT_PRESET_INVALID';
export const BUTLER_AGENT_STORE_UNAVAILABLE = 'BUTLER_AGENT_STORE_UNAVAILABLE';
export const BUTLER_AGENT_UNRESOLVED = 'BUTLER_AGENT_UNRESOLVED';
export const BUTLER_AGENT_MODEL_UNRESOLVED = 'BUTLER_AGENT_MODEL_UNRESOLVED';

export type ButlerAgentErrorCode =
  | typeof BUTLER_AGENT_PRESET_NOT_FOUND
  | typeof BUTLER_AGENT_PRESET_INVALID
  | typeof BUTLER_AGENT_STORE_UNAVAILABLE
  | typeof BUTLER_AGENT_UNRESOLVED
  | typeof BUTLER_AGENT_MODEL_UNRESOLVED;

/** 管家 agent 落库的责任主体（NOT NULL、无外键；可辨识为系统管家，不冒用人类管理员）。 */
export const BUTLER_AGENT_RESPONSIBLE_ID = 'system:butler';

/** 管家 agent 展示名（同组织一条，重名不冲突：唯一键是 org_id + agent_kind）。 */
export const BUTLER_AGENT_DISPLAY_NAME = '管家';

/** 解析失败：携带独立错误码，调用方不得再按「无预设」继续开会话。 */
export class ButlerAgentResolveError extends Error {
  readonly code: ButlerAgentErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: ButlerAgentErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'ButlerAgentResolveError';
    this.code = code;
    this.details = details;
  }
}

/* ───────────────────────────── 形状 ───────────────────────────── */

/** 回声档模型 id：`llm-echo.mjs` 的 `resolveModel` 对任意非空 model 都返回 `{ id: model }`，配 local-echo 插件闭环。 */
export const BUTLER_AGENT_ECHO_MODEL_ID = 'dsh-echo';

export interface ButlerAgentConfig {
  /** 一级：显式指定的 `ps_` 预设 id。 */
  explicitPresetId?: string;
  /** 二级：本组织下按名查的预设名。 */
  presetName?: string;
  /** 覆盖默认责任主体；缺省 `system:butler`。 */
  systemResponsibleId?: string;
  /** 模型一级：显式模型 id（env `BUTLER_AGENT_MODEL`）。 */
  model?: string;
  /** 模型二级：部署默认模型 id（`facade.models[0].id` 口径，非空时兜底）。 */
  defaultModel?: string;
  /** 模型三级：回声档开关（`DSH_ECHO_PROVIDER=1`）；为真时回 `dsh-echo`。 */
  echoProvider?: boolean;
}

export interface ButlerAgentRef {
  agentId: string;
  presetId: string;
}

export interface ButlerAgentLogger {
  info?(message: string): void;
  warn(message: string): void;
}

export interface ButlerAgentService {
  ensureButlerAgent(input: { orgId: string }): Promise<ButlerAgentRef>;
}

export interface ButlerAgentServiceDeps {
  agents: IdentityRepository;
  presets: PresetRepository;
  config?: ButlerAgentConfig;
  logger?: ButlerAgentLogger;
}

function asMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 仓储 / PG 层异常归一为存储不可用（不把 PG 原文抛给调用方）。 */
function storeUnavailable(error: unknown, phase: string): ButlerAgentResolveError {
  return new ButlerAgentResolveError(
    BUTLER_AGENT_STORE_UNAVAILABLE,
    `管家 agent ${phase}：${asMessage(error)}`,
  );
}

/**
 * 造管家绑 agent 服务。纯工厂：仓储与配置注入，便于单测给替身。
 */
export function createButlerAgentService(deps: ButlerAgentServiceDeps): ButlerAgentService {
  const config = deps.config ?? {};
  const responsibleId = config.systemResponsibleId?.trim() || BUTLER_AGENT_RESPONSIBLE_ID;

  /** 模型四级取值：显式模型 → 部署默认模型 → 回声档；全空 fail-fast（不拖到渲染期才变 `missing-model`）。 */
  function resolveModel(): string {
    const explicit = config.model?.trim() ?? '';
    if (explicit !== '') return explicit;
    const fallback = config.defaultModel?.trim() ?? '';
    if (fallback !== '') return fallback;
    if (config.echoProvider === true) return BUTLER_AGENT_ECHO_MODEL_ID;
    throw new ButlerAgentResolveError(
      BUTLER_AGENT_MODEL_UNRESOLVED,
      '未配置 BUTLER_AGENT_MODEL 且无部署默认模型',
    );
  }

  /** 校验命中的预设可用于管家：published、且属于本组织或平台通用。 */
  function assertUsable(preset: Preset, orgId: string, detail: Record<string, unknown>): void {
    if (preset.status !== 'published') {
      throw new ButlerAgentResolveError(BUTLER_AGENT_PRESET_NOT_FOUND, '预设未发布，不能绑定管家', detail);
    }
    if (preset.orgId !== null && preset.orgId !== orgId) {
      throw new ButlerAgentResolveError(BUTLER_AGENT_PRESET_NOT_FOUND, '预设不属于本组织', detail);
    }
  }

  async function resolveExplicitPreset(orgId: string): Promise<Preset> {
    const explicit = config.explicitPresetId?.trim() ?? '';
    if (!explicit.startsWith('ps_')) {
      throw new ButlerAgentResolveError(
        BUTLER_AGENT_PRESET_NOT_FOUND,
        `显式预设 id 非法（应为 ps_ 前缀）：${explicit}`,
        { presetId: explicit },
      );
    }
    let preset: Preset | null;
    try {
      preset = await deps.presets.get(explicit);
    } catch (error) {
      throw storeUnavailable(error, '显式预设读取失败');
    }
    if (preset === null) {
      throw new ButlerAgentResolveError(BUTLER_AGENT_PRESET_NOT_FOUND, `显式预设不存在（${explicit}）`, {
        presetId: explicit,
      });
    }
    assertUsable(preset, orgId, { presetId: explicit });
    return preset;
  }

  async function resolveNamedPreset(orgId: string): Promise<Preset> {
    const name = config.presetName?.trim() ?? '';
    let preset: Preset | null;
    try {
      preset = await deps.presets.findByName(orgId, name);
    } catch (error) {
      throw storeUnavailable(error, '按名预设查询失败');
    }
    if (preset === null) {
      throw new ButlerAgentResolveError(BUTLER_AGENT_PRESET_NOT_FOUND, `按名预设不存在（${name}）`, { name });
    }
    return preset;
  }

  /** draft 补发布；published 原样返回。composer 只吃 published，draft 管家依旧起不来。 */
  async function publishIfDraft(preset: Preset): Promise<Preset> {
    if (preset.status !== 'draft') return preset;
    try {
      return await deps.presets.publish(preset.presetId);
    } catch (error) {
      throw storeUnavailable(error, '管家预设发布失败');
    }
  }

  async function resolveLazyPreset(orgId: string): Promise<Preset> {
    const name = `${BUTLER_AGENT_PRESET_NAME_PREFIX}${orgId}`;
    // 建前先按名复用（含 draft）：重新部署 / 上一次半途失败留下的同名预设直接接管，不新建。
    let existing: Preset | null;
    try {
      existing = await deps.presets.findByName(orgId, name, { includeDraft: true });
    } catch (error) {
      throw storeUnavailable(error, '管家预设按名查询失败');
    }
    if (existing !== null) {
      deps.logger?.info?.(`[butler] preset reused name=${name} preset=${existing.presetId}`);
      return publishIfDraft(existing);
    }

    const manifest = buildButlerAgentManifest(orgId, resolveModel());
    let preset: Preset;
    try {
      preset = await deps.presets.create({ name, orgId, manifest });
    } catch (error) {
      // 同名并发：唯一索引冲突归一后按名重读（含 draft），返回先落库那条，不覆盖既有 manifest。
      if (error instanceof PresetNameConflictError) {
        let winner: Preset | null;
        try {
          winner = await deps.presets.findByName(orgId, name, { includeDraft: true });
        } catch (inner) {
          throw storeUnavailable(inner, '管家预设冲突后重读失败');
        }
        if (winner !== null) {
          deps.logger?.info?.(`[butler] preset reused name=${name} preset=${winner.presetId}`);
          return publishIfDraft(winner);
        }
        throw new ButlerAgentResolveError(
          BUTLER_AGENT_UNRESOLVED,
          '管家预设名称冲突但重读失败',
          { name },
        );
      }
      throw storeUnavailable(error, '管家预设创建失败');
    }
    // composer 只吃 published：惰性预设出生即发布，否则管家拿到 draft 依旧起不来。
    return publishIfDraft(preset);
  }

  async function resolvePreset(orgId: string): Promise<Preset> {
    if (config.explicitPresetId?.trim()) return resolveExplicitPreset(orgId);
    if (config.presetName?.trim()) return resolveNamedPreset(orgId);
    return resolveLazyPreset(orgId);
  }

  return {
    async ensureButlerAgent(input: { orgId: string }): Promise<ButlerAgentRef> {
      const orgId = input.orgId.trim();
      if (orgId === '') {
        throw new ButlerAgentResolveError(BUTLER_AGENT_UNRESOLVED, 'orgId 不能为空');
      }

      // ① 已有管家 agent：原样返回，不重绑、不重发布。
      let existing: AgentIdentity | null;
      try {
        existing = await deps.agents.findActiveByKind(orgId, BUTLER_AGENT_KIND);
      } catch (error) {
        throw storeUnavailable(error, '管家 agent 查询失败');
      }
      if (existing !== null) {
        if (existing.presetId === null) {
          // 管家 agent 存在却没绑预设：这正是本次要堵的坑，显式抛错，不许裸 profile 开会话。
          throw new ButlerAgentResolveError(
            BUTLER_AGENT_UNRESOLVED,
            '管家 agent 存在但未绑定预设（禁止裸 profile）',
            { agentId: existing.agentId },
          );
        }
        return { agentId: existing.agentId, presetId: existing.presetId };
      }

      // ② 解析预设（三级顺序）。
      const preset = await resolvePreset(orgId);

      // ③ 建管家 agent；并发第二路撞唯一索引后重读既有行。
      let agent: AgentIdentity;
      try {
        agent = await deps.agents.createAgent({
          orgId,
          displayName: BUTLER_AGENT_DISPLAY_NAME,
          responsibleId,
          presetId: preset.presetId,
          agentKind: BUTLER_AGENT_KIND,
        });
      } catch (error) {
        if (error instanceof IdentityConflictError) {
          const retry = await deps.agents.findActiveByKind(orgId, BUTLER_AGENT_KIND);
          if (retry !== null && retry.presetId !== null) {
            return { agentId: retry.agentId, presetId: retry.presetId };
          }
          throw new ButlerAgentResolveError(
            BUTLER_AGENT_UNRESOLVED,
            '管家 agent 并发冲突后重读失败',
            { orgId },
          );
        }
        throw storeUnavailable(error, '管家 agent 创建失败');
      }

      if (agent.presetId === null) {
        throw new ButlerAgentResolveError(
          BUTLER_AGENT_UNRESOLVED,
          '管家 agent 创建后未回带预设绑定',
          { agentId: agent.agentId },
        );
      }
      return { agentId: agent.agentId, presetId: agent.presetId };
    },
  };
}
