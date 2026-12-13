/**
 * B29-I18 · identity 模块装配（身份三面：换令牌 / 服务换令牌 / agent 注册）。
 *
 * 与 I28 `createOrgRuntime` 同一手法：**唯一装配入口是纯函数** `createIdentityRuntime(env, deps)`，
 * Nest 侧全部 provider 都从它派生，保证「单测断言的装配」与「运行时装配」是同一份代码。
 *
 * 三条口径：
 *
 * 1. **休眠优先，但不裸奔**：没有 PG 连接串、或没有 ES256 私钥时，模块休眠（不建池、不建令牌服务），
 *    此时三个端点**仍然存在**，但一律 `403 FORBIDDEN`（"模块休眠"）——挂载点不用做 if，探测也不会
 *    撞 404 而误判成"路由没挂"。这是 `dormant endpoint` 与 `缺席` 的区别，也是本条最容易踩错的地方。
 * 2. **一条依赖缺了就只关那一个面**：门面密钥（`DSH__AUTH__PORTALJWTSECRET`）没配只让
 *    `/v1/auth/exchange` 403；`/v1/agents` 的静态令牌没配只让 `/v1/agents` 403。整模块休眠只由
 *    "没 PG / 没私钥"触发——因为那两条是三个面共同的地基。
 * 3. **签发与验签用同一个 `TokenService` 实例**：I14 签、I17 验时靠同一个 kid + 公钥；
 *    这里把公钥也钉进装配（`publicKeyPem` 未配就由私钥导出），避免"签发用一把、验签用另一把"。
 *
 * 环境变量（全部只从 Secret/env 读，不落配置树）：
 *
 * | 变量 | 缺省 | 说明 |
 * |---|---|---|
 * | `DSH__IDENTITY__PG__URL` | 回落 `DSH__SESSION__PG__URL` | 缺 → 整模块休眠 |
 * | `DSH__IDENTITY__PG__POOLMAX` | 回落 `DSH__SESSION__PG__POOLMAX`，再缺省 `5` | |
 * | `DSH__IDENTITY__ES256_PRIVATEKEY` | — | PEM；缺 → 整模块休眠（签不出令牌） |
 * | `DSH__IDENTITY__ES256_PUBLICKEY` | 由私钥导出 | PEM |
 * | `DSH__IDENTITY__ES256_KID` | `dsh-1` | 轮换时新旧并存 |
 * | `DSH__AUTH__PORTALURL` | `http://portal.dsh23.svc.cluster.local:3080` | 门户根地址 |
 * | `DSH__AUTH__PORTALJWTSECRET` | — | 缺 → 只有 `/v1/auth/exchange` 403 |
 * | `DSH__AUTH__MAXTOKENAGESECONDS` | `300` | 契约 §2.3 |
 * | `DSH__IDENTITY__TOKEN` | — | `/v1/agents` 的静态令牌；缺 → 该面 403 |
 * | `DSH__IDENTITY__UID` | `u-identity-admin` | 静态主体 uid |
 * | `DSH__IDENTITY__ORGID` | 不绑组织 | 配了则跨 org 一律 403 |
 * | `DSH__IDENTITY__CLIENTSCOPES` | `{}` | JSON：`{"<clientId>":["event:write"]}`（I15 白名单） |
 * | `DSH__AUDIT__ADMINTOKEN` | — | B37-I08：**复用**既有管理凭据（与 `admin/*` 同一枚），只用于 `/v1/auth/token` 的 `ttlClass:'long'` 分支；缺 → 长效档关闭（fail-closed 403） |
 *
 * B36-I11（装配接线）：`/v1/agents` 的 `ownership` / `audit` 两个端口是 I03 加在控制器上的
 * **可选**依赖，但"可选"只该是**契约**可选，不该是**装配**可选——本模块补上第二个装配入口：
 * `IdentityRuntimeDeps.ownership` / `.audit` 一路传到 `AgentController`，Nest 侧再由
 * `AGENT_OWNERSHIP_PORT`（PG 归属注册表，`config.fourlib.pg` 决定 PG / 内存形态）与 `AuditService` 注入。
 *
 * 为什么端口构造放在这里：`mount.runtime.ts` 已经在 import 本文件（`createIdentityRuntime`），
 * 反向 import 会成环；而端口本体（`AgentOwnershipPort`）本来就是 identity 侧的契约，
 * 装配桥（`createAgentOwnershipPort`）跟随契约走，四库只提供注册表实现、不反向依赖 identity。
 */

import { Injectable, Logger, Module, OnModuleInit } from '@nestjs/common';
import { AuditService } from '../audit/audit.service.js';
import type { PlatformConfig } from '../config/config.loader.js';
import { PLATFORM_CONFIG } from '../config/config.module.js';
import { MemoryOwnershipRegistry } from '../fourlib/ownership.js';
import { PgOwnershipRegistry } from '../fourlib/pg-ownership.js';
import { createFourLibPgPool } from '../fourlib/pg-pool.js';
import { createSessionPgPool, type PgPoolWithEnd } from '../session/session-binding.js';
import { createOrgMembersService } from '../org/members.service.js';
import { PresetRepository } from '../org/preset.repository.js';
import {
  AuthExchangeController,
  DEFAULT_MAX_PORTAL_TOKEN_AGE_SECONDS,
} from './auth.controller.js';
import { AuthTokenController, agentCredentialServicePort } from './service-auth.controller.js';
import {
  AGENTS_PATH,
  AgentController,
  staticAgentTokenAuth,
  type AgentAuditPort,
  type AgentOwnershipPort,
} from './agents.controller.js';
import { CredentialController } from './credentials.controller.js';
import { IdentityRepository } from './identity.repository.js';
import { createButlerAgentService, type ButlerAgentService } from './butler-agent.service.js';
import { PortalAuthAdapter } from './portal-auth.adapter.js';
import { PgRevocationStore, RevocationService } from './revocation.service.js';
import { TokenService } from './token.service.js';

/* ───────────────────────────── DI token ───────────────────────────── */

export const IDENTITY_RUNTIME = 'IDENTITY_RUNTIME';
export const IDENTITY_PG_POOL = 'IDENTITY_PG_POOL';
export const IDENTITY_REPOSITORY = 'IDENTITY_REPOSITORY';
export const IDENTITY_TOKEN_SERVICE = 'IDENTITY_TOKEN_SERVICE';
export const IDENTITY_REVOCATION_SERVICE = 'IDENTITY_REVOCATION_SERVICE';
export const IDENTITY_PORTAL_ADAPTER = 'IDENTITY_PORTAL_ADAPTER';
export const IDENTITY_AUTH_CONTROLLER = 'IDENTITY_AUTH_CONTROLLER';
export const IDENTITY_SERVICE_AUTH_CONTROLLER = 'IDENTITY_SERVICE_AUTH_CONTROLLER';
export const IDENTITY_AGENTS_CONTROLLER = 'IDENTITY_AGENTS_CONTROLLER';
export const IDENTITY_CREDENTIALS_CONTROLLER = 'IDENTITY_CREDENTIALS_CONTROLLER';
export const BUTLER_AGENT_SERVICE = 'BUTLER_AGENT_SERVICE';
/** B36-I11：`/v1/agents` 的归属登记端口（`AgentOwnershipPort`）。 */
export const AGENT_OWNERSHIP_PORT = 'AGENT_OWNERSHIP_PORT';

/** 三个面的路由（装配日志与挂载点都读这份，别在别处手写字符串）。 */
export const IDENTITY_ROUTES = ['/v1/auth/exchange', '/v1/auth/token', AGENTS_PATH, '/v1/agents/:id/credentials'] as const;

/* ───────────────────────────── HTTP 形状 ───────────────────────────── */

export interface IdentityHttpRequest {
  method: string;
  path: string;
  headers: Record<string, string | undefined>;
  body?: string;
}

/**
 * 三个控制器共用的最小端点形状：I14/I15 出 `AuthHttpResponse`，I16 出 `AgentHttpResponse`，
 * 字段完全一致（status/headers/body），所以只要 `handleHttp` 就够——挂载侧不关心是哪一个。
 */
export interface IdentityHttpEndpoint {
  handleHttp(request: IdentityHttpRequest): Promise<{ status: number; headers: Record<string, string>; body: string }>;
}

/** 休眠/缺依赖时的 fail-closed 端点：`403 FORBIDDEN`，**不是 404**（挂载点不该靠 if 判断在不在）。 */
export function dormantEndpoint(endpoint: string, reason: string): IdentityHttpEndpoint {
  return {
    async handleHttp(): Promise<{ status: number; headers: Record<string, string>; body: string }> {
      return {
        status: 403,
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ error: { code: 'FORBIDDEN', message: `identity 模块不可用：${reason}`, details: { endpoint } } }),
      };
    },
  };
}

/* ──────────────────── B36-I11 · 归属端口（identity 侧装配桥） ──────────────────── */

/**
 * 把"按组织建注册表"的工厂包成 `AgentOwnershipPort`（只暴露 `registerAssistant`）。
 *
 * 为什么按**目标组织**建、而不是全局一个实例：`PgOwnershipRegistry` 的组织是**构造期绑定**的
 * （`new PgOwnershipRegistry(pool, { orgId })`，`registerAssistant` 只有两个形参），而
 * `POST /v1/agents` 会把 agent 实际所属组织作为第三参传进来（`agents.controller.ts` 的
 * `registerOwnership(created, subject, targetOrgId)`）。这里按该组织取（并缓存）一份注册表，
 * 避免"一个部署多组织"时把归属行写进别的组织空间——那种行四库侧按组织查是读不到的，
 * 归属闸门会从"拦越权"退化成"谁都拦"（B35-I13 的故障形态）。
 *
 * 组织为空（调用方没给）时退化成"未绑定组织"的注册表：`org_id` 落 `NULL`，
 * 由 `orgId` 缺省即拒绝的调用方（控制器要求 `orgId` 必填）在更上层挡住。
 */
export function createAgentOwnershipPort(
  createRegistry: (orgId: string | null) => AgentOwnershipPort,
): AgentOwnershipPort {
  const registries = new Map<string, AgentOwnershipPort>();
  return {
    async registerAssistant(userId: string, assistantId: string, orgId?: string): Promise<void> {
      const key = (orgId ?? '').trim();
      let registry = registries.get(key);
      if (registry === undefined) {
        registry = createRegistry(key === '' ? null : key);
        registries.set(key, registry);
      }
      await registry.registerAssistant(userId, assistantId, orgId);
    },
  };
}

/**
 * 生产装配：按 `PlatformConfig` 选 PG / 内存归属注册表。
 *
 * 与 `gateway.module.ts` 的 `createOwnershipRegistry` **同一口径**（同一个开关、同一个组织来源），
 * 差别只有两点，都是必需的：
 * 1. 这里是**端口**（`AgentOwnershipPort`）而不是注册表：identity 只认 `registerAssistant`；
 * 2. 注册表的组织维度按**请求进来**的组织取（见 `createAgentOwnershipPort`），未给时回落部署级
 *    `DSH__ORG__ORGID`。
 *
 * fail-closed 两处（判据 2 的装配期那一半）：`fourlib.pg.enabled=true` 却没有连接串 / 没有部署级组织，
 * 一律**装配期抛错**——否则起来之后 `POST /v1/agents` 会照常 201，但归属写不进去（或写进 NULL 组织），
 * 那正是 B35「合入 ≠ 可达」的静默形态。
 *
 * `fourlib.pg.enabled=false` 是**本地/mock 形态**（与 `MemoryFourLibProvider` 同款）：进程内登记、
 * 重启即失。非 local 环境由 `config.loader` 强制注入四库 PG（`fourlib.pg.url` 为空即拒启），
 * 所以这条分支到不了生产。
 */
export function createAgentOwnershipWiring(config: PlatformConfig): { ownership: AgentOwnershipPort } {
  const deploymentOrgId = (config.org.orgId ?? '').trim();
  if (!config.fourlib.pg.enabled) {
    return { ownership: createAgentOwnershipPort(() => new MemoryOwnershipRegistry()) };
  }
  const url = config.fourlib.pg.url.trim();
  if (url === '') {
    throw new Error(
      'agent 归属装配失败：fourlib.pg.enabled=true 但未注入 DSH__FOURLIB__PG__URL' +
        '——创建 agent 将无法登记四库归属（fail-closed，拒绝启动）',
    );
  }
  if (deploymentOrgId === '') {
    throw new Error(
      'agent 归属装配失败：fourlib.pg.enabled=true 但 DSH__ORG__ORGID 为空' +
        '——归属行会落 NULL 组织空间，任何组织都读不到（fail-closed，拒绝启动）',
    );
  }
  const pool = createFourLibPgPool(url, config.fourlib.pg.poolMax);
  return {
    ownership: createAgentOwnershipPort(
      (orgId) => new PgOwnershipRegistry(pool, { orgId: orgId ?? deploymentOrgId }),
    ),
  };
}

/* ───────────────────────────── 运行时形状 ───────────────────────────── */

export type IdentityDormantReason = 'no-pg' | 'no-es256-key';

export interface IdentityRuntime {
  dormant: boolean;
  /** 休眠原因（激活时为空数组）；`dormant` 只由 `no-pg` / `no-es256-key` 触发。 */
  dormantReasons: IdentityDormantReason[];
  /** 每个面的不可用原因：`undefined` = 该面真实可用。 */
  unavailable: { exchange?: string; serviceToken?: string; agents?: string; credentials?: string };
  pool?: PgPoolWithEnd;
  repository?: IdentityRepository;
  tokenService?: TokenService;
  revocationService?: RevocationService;
  portalAdapter?: PortalAuthAdapter;
  /** B30-I45a：管家绑 agent 服务（休眠时 undefined；I45b 装配链消费）。 */
  butlerAgentService?: ButlerAgentService;
  /**
   * B36-I11：装配进来的归属登记端口（同一份也给了 `agentsController`）。
   * 未注入时 `undefined`（挂载面在激活态要求必须给，见 `mount.runtime.ts` 的装配期 fail-closed）。
   */
  agentOwnership?: AgentOwnershipPort;
  /** B36-I11：装配进来的审计端口（`AuditService.record` 同形）。 */
  agentAudit?: AgentAuditPort;
  authController: IdentityHttpEndpoint;
  serviceAuthController: IdentityHttpEndpoint;
  agentsController: IdentityHttpEndpoint;
  credentialsController: IdentityHttpEndpoint;
}

export interface IdentityRuntimeDeps {
  /** 建池函数（测试注入假池；生产用 `createSessionPgPool`）。 */
  createPool?: (connectionString: string, poolMax: number) => PgPoolWithEnd;
  /** 时钟（测试用）。 */
  now?: () => number;
  /**
   * B36-I11：agent 创建后的归属登记端口（`AgentOwnershipPort`）。
   * 缺省 = 不登记（与 `AgentControllerOptions.ownership` 的可选契约一致）；
   * **挂载面在激活态要求必须给**（见 `mount.runtime.ts` 的装配期 fail-closed）。
   */
  ownership?: AgentOwnershipPort;
  /** B36-I11：归属登记失败 / 孤儿态的审计端口（`AuditEventInput`）。 */
  audit?: AgentAuditPort;
}

function read(env: Record<string, string | undefined>, key: string): string {
  return (env[key] ?? '').trim();
}

/** 带换行的 PEM 常常被 Secret 存成字面 `\n`：两种形态都吃。 */
function normalizePem(raw: string): string {
  return raw.includes('\\n') ? raw.replace(/\\n/g, '\n') : raw;
}

function readPoolMax(env: Record<string, string | undefined>): number {
  const raw = Number(read(env, 'DSH__IDENTITY__PG__POOLMAX') || read(env, 'DSH__SESSION__PG__POOLMAX') || '5');
  return Number.isFinite(raw) && raw > 0 ? raw : 5;
}

/** I15 的 client 白名单：JSON 对象，解析失败**抛错**（装配错就启动失败，别静默成空白名单）。 */
export function parseClientScopes(raw: string): Record<string, string[]> {
  const text = raw.trim();
  if (text === '') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('DSH__IDENTITY__CLIENTSCOPES 不是合法 JSON（期望 {"<clientId>":["event:write"]}）');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('DSH__IDENTITY__CLIENTSCOPES 必须是对象');
  }
  const out: Record<string, string[]> = {};
  for (const [clientId, scopes] of Object.entries(parsed as Record<string, unknown>)) {
    if (!Array.isArray(scopes) || scopes.some((s) => typeof s !== 'string')) {
      throw new Error(`DSH__IDENTITY__CLIENTSCOPES 的 ${clientId} 必须是字符串数组`);
    }
    out[clientId] = [...(scopes as string[])];
  }
  return out;
}

/**
 * 纯函数装配：给定 env 与建池函数，返回仓储 / 令牌服务 / 三个端点。
 *
 * 任何一步"缺东西"都不抛错，而是把该面换成一个 `dormantEndpoint`——**装配本身零副作用、
 * 永远成功**，这样 server 启动不会因为"演示期没配 ES256 私钥"整个起不来。
 */
export function createIdentityRuntime(
  env: Record<string, string | undefined> = process.env,
  deps: IdentityRuntimeDeps = {},
): IdentityRuntime {
  const url = read(env, 'DSH__IDENTITY__PG__URL') || read(env, 'DSH__SESSION__PG__URL');
  const privateKeyPem = normalizePem(read(env, 'DSH__IDENTITY__ES256_PRIVATEKEY'));

  const dormantReasons: IdentityDormantReason[] = [];
  if (url === '') dormantReasons.push('no-pg');
  if (privateKeyPem === '') dormantReasons.push('no-es256-key');

  if (dormantReasons.length > 0) {
    const why =
      dormantReasons.includes('no-pg') && dormantReasons.includes('no-es256-key')
        ? '未配置 PG 与 ES256 私钥'
        : dormantReasons.includes('no-pg')
          ? '未配置 PG（DSH__IDENTITY__PG__URL / DSH__SESSION__PG__URL）'
          : '未配置 ES256 私钥（DSH__IDENTITY__ES256_PRIVATEKEY）';
    return {
      dormant: true,
      dormantReasons,
      unavailable: { exchange: why, serviceToken: why, agents: why, credentials: why },
      authController: dormantEndpoint('/v1/auth/exchange', why),
      serviceAuthController: dormantEndpoint('/v1/auth/token', why),
      agentsController: dormantEndpoint(AGENTS_PATH, why),
      credentialsController: dormantEndpoint('/v1/agents/:id/credentials', why),
    };
  }

  const pool = (deps.createPool ?? createSessionPgPool)(url, readPoolMax(env));
  const now = deps.now;
  const repository = new IdentityRepository(pool);
  // B30-I19：agent 绑定预设时的存在性探针（与 PresetController 同一仓储口径）。
  const presetRepository = new PresetRepository(pool);
  // B30-I45a：管家绑 agent 服务；配置（显式预设 id / 预设名）从 env 归一后注入，服务本身不直读 env。
  const butlerAgentService = createButlerAgentService({
    agents: repository,
    presets: presetRepository,
    config: {
      explicitPresetId: read(env, 'BUTLER_AGENT_PRESET') || undefined,
      presetName: read(env, 'BUTLER_AGENT_PRESET_NAME') || undefined,
    },
  });
  const revocationService = new RevocationService(new PgRevocationStore(pool), now === undefined ? {} : { now });
  const tokenService = new TokenService({
    privateKeyPem,
    ...(read(env, 'DSH__IDENTITY__ES256_PUBLICKEY') === ''
      ? {}
      : { publicKeyPem: normalizePem(read(env, 'DSH__IDENTITY__ES256_PUBLICKEY')) }),
    kid: read(env, 'DSH__IDENTITY__ES256_KID') || 'dsh-1',
    ...(now === undefined ? {} : { now }),
  });

  // ── 面 1：/v1/auth/exchange（I14）──
  const portalSecret = read(env, 'DSH__AUTH__PORTALJWTSECRET');
  const portalUrl = read(env, 'DSH__AUTH__PORTALURL') || 'http://portal.dsh23.svc.cluster.local:3080';
  const rawMaxAge = Number(read(env, 'DSH__AUTH__MAXTOKENAGESECONDS') || String(DEFAULT_MAX_PORTAL_TOKEN_AGE_SECONDS));
  const maxTokenAgeSeconds =
    Number.isFinite(rawMaxAge) && rawMaxAge > 0 ? rawMaxAge : DEFAULT_MAX_PORTAL_TOKEN_AGE_SECONDS;
  const portalAdapter = portalSecret === '' ? undefined : new PortalAuthAdapter({ baseUrl: portalUrl, jwtSecret: portalSecret });
  const authController: IdentityHttpEndpoint =
    portalAdapter === undefined
      ? dormantEndpoint('/v1/auth/exchange', '未配置门户密钥（DSH__AUTH__PORTALJWTSECRET）')
      : new AuthExchangeController({
          portal: portalAdapter,
          /**
           * B35-I12：exchange 的组织/角色判定改读 `org_membership`（唯一运行时成员真相源），
           * 由 I02 的 `OrgMembersService` 提供 uid 反查口——身份域不持有成员 SQL（唯一出处仍在 org/），
           * 成员 API 的写与本端点的读打同一张表、都不缓存，所以邀请/移除/降权下一次 exchange 即生效（R1-02）。
           */
          orgs: createOrgMembersService({ pool }),
          tokens: tokenService,
          epochs: revocationService,
          maxTokenAgeSeconds,
        });

  // ── 面 2：/v1/auth/token（I15）──
  // I15 的凭据端口要的是 `() => Date`（仓储接口口径），而模块级 `now` 是毫秒数——包一层。
  const credentialsNow = now === undefined ? undefined : (): Date => new Date(now());
  const serviceAuthController: IdentityHttpEndpoint = new AuthTokenController({
    credentials: agentCredentialServicePort(repository, credentialsNow),
    tokens: tokenService,
    clientScopes: parseClientScopes(read(env, 'DSH__IDENTITY__CLIENTSCOPES')),
    epochs: revocationService,
    /**
     * B37-I08：长效档（`ttlClass:'long'`）的签发闸。
     *
     * 复用的是**既有**管理凭据 `DSH__AUDIT__ADMINTOKEN`（与 `admin/admin-auth.ts` 同一枚，
     * 不是为长效档新增的独立凭据）⇒ 该凭据泄漏的影响面包含长效令牌签发（见 debt-07）。
     * **空配置（缺 / 空串）⇒ 不传**：控制器内 `adminToken` 为空即 fail-closed，
     * 任何 `ttlClass:'long'` 请求一律 `403 TOKEN_LONG_TTL_FORBIDDEN`，绝不降级成 1800s 照签。
     */
    ...(read(env, 'DSH__AUDIT__ADMINTOKEN') === '' ? {} : { adminToken: read(env, 'DSH__AUDIT__ADMINTOKEN') }),
  });

  // ── 面 3：/v1/agents（I16）──
  const staticToken = read(env, 'DSH__IDENTITY__TOKEN');
  const staticOrgId = read(env, 'DSH__IDENTITY__ORGID');
  const staticAuth = staticAgentTokenAuth({
    token: staticToken,
    subject: {
      uid: read(env, 'DSH__IDENTITY__UID') || 'u-identity-admin',
      scopes: ['*'],
      typ: 'user',
      ...(staticOrgId === '' ? {} : { orgId: staticOrgId }),
    },
  });
  const agentsController: IdentityHttpEndpoint =
    staticToken === ''
      ? dormantEndpoint(AGENTS_PATH, '未配置静态令牌（DSH__IDENTITY__TOKEN）')
      : new AgentController({
          auth: staticAuth,
          repository,
          presetExists: async (presetId) => (await presetRepository.get(presetId)) !== null,
          // B36-I11：I03 的两个可选依赖在这里真正接上（缺省不传 = 维持既有行为，不造假的实现）
          ...(deps.ownership === undefined ? {} : { ownership: deps.ownership }),
          ...(deps.audit === undefined ? {} : { audit: deps.audit }),
        });

  // ── 面 3b：/v1/agents/:id/credentials（B32-I10b）——与 agents 同一静态令牌面，仓储复用同一实例。
  const credentialsController: IdentityHttpEndpoint =
    staticToken === ''
      ? dormantEndpoint('/v1/agents/:id/credentials', '未配置静态令牌（DSH__IDENTITY__TOKEN）')
      : new CredentialController({ auth: staticAuth, repository });

  return {
    dormant: false,
    dormantReasons: [],
    unavailable: {
      ...(portalAdapter === undefined ? { exchange: '未配置门户密钥（DSH__AUTH__PORTALJWTSECRET）' } : {}),
      ...(staticToken === ''
        ? { agents: '未配置静态令牌（DSH__IDENTITY__TOKEN）', credentials: '未配置静态令牌（DSH__IDENTITY__TOKEN）' }
        : {}),
    },
    pool,
    repository,
    tokenService,
    revocationService,
    ...(portalAdapter === undefined ? {} : { portalAdapter }),
    butlerAgentService,
    // B36-I11：装配进来的端口原样回读（"端口真的到了 identity 侧"要可断言，不靠猜）
    ...(deps.ownership === undefined ? {} : { agentOwnership: deps.ownership }),
    ...(deps.audit === undefined ? {} : { agentAudit: deps.audit }),
    authController,
    serviceAuthController,
    agentsController,
    credentialsController,
  };
}

/** 装配期一行日志：休眠打原因，激活打路由与"哪几个面被关掉"。 */
@Injectable()
export class IdentityBootstrap implements OnModuleInit {
  private readonly log = new Logger(IdentityBootstrap.name);

  constructor(private readonly runtime: IdentityRuntime) {}

  onModuleInit(): void {
    if (this.runtime.dormant) {
      this.log.warn(`identity 模块休眠：[${this.runtime.dormantReasons.join(',')}] 三个端点一律 403`);
      return;
    }
    const off = Object.keys(this.runtime.unavailable);
    this.log.log(
      `identity 模块已装配：令牌服务 ${String(this.runtime.tokenService?.kid ?? '?')} → ${IDENTITY_ROUTES.join(' ')}` +
        `${off.length === 0 ? '' : `（关闭的面：${off.join('/')}）`}`,
    );
  }
}

@Module({
  providers: [
    /**
     * B36-I11：归属登记端口。**在 DI 里建、不在这里 `new` 控制器内部的实例**——
     * 端口由 `config.fourlib.pg` 选 PG / 内存实现（与 `GatewayModule` 同一开关），
     * 缺连接串 / 缺部署组织即抛错（装配期 fail-closed，见 `createAgentOwnershipWiring`）。
     */
    {
      provide: AGENT_OWNERSHIP_PORT,
      inject: [PLATFORM_CONFIG],
      useFactory: (config: PlatformConfig): AgentOwnershipPort => createAgentOwnershipWiring(config).ownership,
    },
    {
      provide: IDENTITY_RUNTIME,
      // B36-I11：审计端口取 DI 里**既有**的 `AuditService`（`AuditModule` @Global 且 exports 了它），
      // 适配成 `AgentAuditPort` 的 `record` 形状。严禁 `new AuditService(...)`：那等于伪造审计。
      inject: [AuditService, AGENT_OWNERSHIP_PORT],
      useFactory: (audit: AuditService, ownership: AgentOwnershipPort): IdentityRuntime =>
        createIdentityRuntime(process.env, {
          ownership,
          audit: { record: (event) => audit.record(event) },
        }),
    },
    {
      provide: IDENTITY_PG_POOL,
      inject: [IDENTITY_RUNTIME],
      useFactory: (runtime: IdentityRuntime): PgPoolWithEnd | undefined => runtime.pool,
    },
    {
      provide: IDENTITY_REPOSITORY,
      inject: [IDENTITY_RUNTIME],
      useFactory: (runtime: IdentityRuntime): IdentityRepository | undefined => runtime.repository,
    },
    {
      provide: IDENTITY_TOKEN_SERVICE,
      inject: [IDENTITY_RUNTIME],
      useFactory: (runtime: IdentityRuntime): TokenService | undefined => runtime.tokenService,
    },
    {
      provide: IDENTITY_REVOCATION_SERVICE,
      inject: [IDENTITY_RUNTIME],
      useFactory: (runtime: IdentityRuntime): RevocationService | undefined => runtime.revocationService,
    },
    {
      provide: IDENTITY_PORTAL_ADAPTER,
      inject: [IDENTITY_RUNTIME],
      useFactory: (runtime: IdentityRuntime): PortalAuthAdapter | undefined => runtime.portalAdapter,
    },
    {
      provide: IDENTITY_AUTH_CONTROLLER,
      inject: [IDENTITY_RUNTIME],
      useFactory: (runtime: IdentityRuntime): IdentityHttpEndpoint => runtime.authController,
    },
    {
      provide: IDENTITY_SERVICE_AUTH_CONTROLLER,
      inject: [IDENTITY_RUNTIME],
      useFactory: (runtime: IdentityRuntime): IdentityHttpEndpoint => runtime.serviceAuthController,
    },
    {
      provide: IDENTITY_AGENTS_CONTROLLER,
      inject: [IDENTITY_RUNTIME],
      useFactory: (runtime: IdentityRuntime): IdentityHttpEndpoint => runtime.agentsController,
    },
    {
      provide: IDENTITY_CREDENTIALS_CONTROLLER,
      inject: [IDENTITY_RUNTIME],
      useFactory: (runtime: IdentityRuntime): IdentityHttpEndpoint => runtime.credentialsController,
    },
    {
      provide: BUTLER_AGENT_SERVICE,
      inject: [IDENTITY_RUNTIME],
      useFactory: (runtime: IdentityRuntime): ButlerAgentService | undefined => runtime.butlerAgentService,
    },
    IdentityBootstrap,
  ],
  exports: [
    IDENTITY_RUNTIME,
    IDENTITY_PG_POOL,
    IDENTITY_REPOSITORY,
    IDENTITY_TOKEN_SERVICE,
    IDENTITY_REVOCATION_SERVICE,
    IDENTITY_PORTAL_ADAPTER,
    IDENTITY_AUTH_CONTROLLER,
    IDENTITY_SERVICE_AUTH_CONTROLLER,
    IDENTITY_AGENTS_CONTROLLER,
    IDENTITY_CREDENTIALS_CONTROLLER,
    BUTLER_AGENT_SERVICE,
    AGENT_OWNERSHIP_PORT,
  ],
})
export class IdentityModule {}
