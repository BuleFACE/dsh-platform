/**
 * B29-`I18-挂载` · server 装配收口（纯函数运行时）。
 *
 * 一句话：**把四组框架无关控制器接到真 URL 上，并且只在这里接**。
 *
 * 为什么做成纯函数：装饰器元数据在 esbuild 下会丢（Nest 起不来），所以验收不能靠起 Nest；
 * `createMountRuntime()` 与 Nest 的 provider 是同一个函数，冒烟脚本起个 `node:http` 就能打真 HTTP，
 * 与 I28 `createOrgRuntime` / I18 `createIdentityRuntime` 同一手法——**单测装配 == 运行时装配**。
 *
 * 挂载面（六条，ticker 与 `/mcp` 由 I46 的中间件自己接，见 `route-table.ts` 的说明）：
 *   `/v1/orgs/*` `/v1/presets*` `/v1/tasks*` `/v1/agents` ← 平台令牌（8 词 scope）
 *   `/v1/auth/exchange` `/v1/auth/token`                ← 自己做鉴权（发令牌的地方）
 *
 * 三条硬口径：
 *   1. **不匹配就返回 `null`**，中间件据此 `next()`。`/mcp`、`/v1/ticker/fire`、facade、healthz
 *      全部靠这条让出去——控制器永远不许抢别人家的路径。
 *   2. **控制器用 `alsSubjectAuth()` 重建**，不用 I28/I18 里那套静态令牌 auth：
 *      平台令牌验签要 epoch（异步），控制器端口是同步的，所以"中间件异步验好 → ALS 带进去"。
 *      这不改 I21/I23/I25/I16 一行代码（它们只认 `Subject` 形状）。
 *   3. **休眠 fail-closed 403**（不是 404）：挂载点不该靠"存不存在"判断，缺件要说清缺什么。
 */

import { BOOTSTRAP_PATH, BootstrapController, type BootstrapEndpoint } from '../bootstrap/bootstrap.controller.js';
import { BootstrapService } from '../bootstrap/bootstrap.service.js';
import { AgentController } from '../identity/agents.controller.js';
import { CredentialController, matchCredentialRoute } from '../identity/credentials.controller.js';
import { IdentityRepository } from '../identity/identity.repository.js';
import {
  createIdentityRuntime,
  dormantEndpoint,
  type IdentityHttpEndpoint,
  type IdentityRuntime,
} from '../identity/identity.module.js';
import { MembersController } from '../org/members.controller.js';
import type { OrgMembersAuditPort, OrgMembersService } from '../org/members.service.js';
import { OrgConfigController } from '../org/org-config.controller.js';
import { PresetController } from '../org/preset.controller.js';
import type { PresetRepository } from '../org/preset.repository.js';
import { TaskController } from '../org/task.controller.js';
import { createOrgRuntime, type OrgRuntime } from '../org/org.module.js';
import type { PgPoolWithEnd } from '../session/session-binding.js';
import { alsSubjectAuth, authorizePlatformRequest, runWithSubject } from './platform-subject.js';
import { MOUNT_PATHS, matchMountRoute } from './route-table.js';

/* ───────────────────────────── 形状 ───────────────────────────── */

/** 装配运行时 DI token（与 `MountRuntime` 同文件，避免 module ↔ 控制器循环引用）。 */
export const MOUNT_RUNTIME = 'MOUNT_RUNTIME';

export interface MountHttpResult {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export interface MountRequest {
  method: string;
  /** 原始 url（含 query）——路由表按路径部分匹配，控制器拿到的是全量 url。 */
  url: string;
  headers: Record<string, string | undefined>;
  body?: string;
}

export type MountFaceState = 'ready' | 'dormant';

export interface MountRuntimeStatus {
  /** 挂载的六条路径（启动日志与验收脚本都读这份）。 */
  routes: readonly string[];
  org: MountFaceState;
  identity: MountFaceState;
  /** 平台令牌验签（= identity 的 ES256 私钥）：没有它，除 `/v1/auth/*` 外一律 403。 */
  platformAuth: MountFaceState;
  agents: MountFaceState;
}

export interface MountRuntime {
  status(): MountRuntimeStatus;
  /** 返回 `null` = 不归我管，调用方必须 `next()`。 */
  handle(request: MountRequest): Promise<MountHttpResult | null>;
  /**
   * B30-I21：内部读预设口（`GET /internal/presets/:presetId`）复用同一份 org 仓储；
   * 休眠（无 PG）时 `undefined`，控制器回 503。
   */
  presetRepository?: PresetRepository;
  /**
   * B30-I24：agent 绑定只读仓储（门面把 `agt_` agentId 解析成 presetId 用）；
   * 休眠（无 PG）时 `undefined`，门面按无预设降级。
   */
  agentRepository?: IdentityRepository;
  /** B32-I09：引导端点；复用本运行时 org / identity 仓储，不自建池。 */
  bootstrapController: BootstrapEndpoint;
  /**
   * B35-I14：成员服务实例（休眠时 `undefined`）。与 `presetRepository` / `agentRepository` 同款只读槽位：
   * 给上层（冒烟、I12 的 exchange 反查之外的读口）一个**不新建**就能拿到同一实例的入口，
   * 也让"装配出的确实是真实例"能在单测里直接断言。
   */
  orgMembersService?: OrgMembersService;
}

export interface MountRuntimeDeps {
  /** 建池函数（测试注入假池；生产用 `createSessionPgPool`）。org 与 identity 共用这一份。 */
  createPool?: (connectionString: string, poolMax: number) => PgPoolWithEnd;
  /** 时钟（测试用）。 */
  now?: () => number;
  /**
   * 成员变更的审计端口（B35-I14）：Nest 侧由 `mount.module.ts` 注入 DI 里**既有**的 `AuditService`，
   * 经 `(input) => audit.record(input)` 适配后传进来。
   *
   * 端口类型是**函数**（`OrgMembersAuditPort = (input) => Promise<void>`，members.service.ts:211），
   * 服务内部按 `this.audit(event)` 调用 —— 直接传实例会在运行时抛 `this.audit is not a function`，
   * 而 `writeAudit` 的 try/catch 会把它静默吞掉（零审计且不报错）。所以装配侧必须显式适配成函数。
   * 不传 = 成员服务不写审计（I02 契约），此处绝不造假的审计实现。
   */
  audit?: OrgMembersAuditPort;
}

/* ───────────────────────────── 小工具 ───────────────────────────── */

const JSON_HEADERS: Record<string, string> = { 'content-type': 'application/json; charset=utf-8' };

/** 契约 §1.3 信封。 */
export function mountError(status: number, code: string, message: string, details?: Record<string, unknown>): MountHttpResult {
  return {
    status,
    headers: { ...JSON_HEADERS },
    body: JSON.stringify({ error: { code, message, ...(details === undefined ? {} : { details }) } }),
  };
}

function dormantResult(endpoint: string, reason: string): MountHttpResult {
  return mountError(403, 'FORBIDDEN', `该面不可用：${reason}`, { endpoint });
}

/* ───────────────────────────── 装配 ───────────────────────────── */

/**
 * 纯函数装配：给定 env，返回六条路径的挂载运行时。
 *
 * 装配本身**零副作用**（不连库、不连 NATS、不监听端口），第一次 `handle()` 才会打库。
 * 缺件不抛错、只休眠——server 不能因为"演示期没配 ES256 私钥"整个起不来。
 */
export function createMountRuntime(
  env: Record<string, string | undefined> = process.env,
  deps: MountRuntimeDeps = {},
): MountRuntime {
  const orgRuntime: OrgRuntime = createOrgRuntime(env, {
    ...(deps.createPool === undefined ? {} : { createPool: deps.createPool }),
    // B35-I14 · 成员审计端口透传（`createOrgRuntime` 在休眠态早退，故休眠时它不会被用到）
    ...(deps.audit === undefined ? {} : { audit: deps.audit }),
  });
  const identityRuntime: IdentityRuntime = createIdentityRuntime(
    env,
    deps.createPool === undefined && deps.now === undefined
      ? {}
      : {
          ...(deps.createPool === undefined ? {} : { createPool: deps.createPool }),
          ...(deps.now === undefined ? {} : { now: deps.now }),
        },
  );

  // 一份连接池给两边用（org 与 identity 读的是同一个 `DSH__SESSION__PG__URL`，建两个池纯浪费）
  const pool = orgRuntime.pool ?? identityRuntime.pool;

  /* ── org 三面：用 ALS 主体重新装一遍（仓储复用 createOrgRuntime 建的） ── */
  const orgDormantReason = '未配置 PG（DSH__ORG__PG__URL / DSH__SESSION__PG__URL）';
  let orgConfigEndpoint: IdentityHttpEndpoint;
  let presetEndpoint: IdentityHttpEndpoint;
  let taskEndpoint: IdentityHttpEndpoint;
  let membersEndpoint: IdentityHttpEndpoint;
  let presetRepository: PresetRepository | undefined;
  // B35-I14：成员服务本身（休眠态无）—— 既给 `/v1/orgs/:orgId/members` 端点用，也从运行时只读暴露一份。
  const membersService = orgRuntime.orgMembersService;
  if (orgRuntime.dormant) {
    orgConfigEndpoint = dormantEndpoint('/v1/orgs/:orgId/config', orgDormantReason);
    presetEndpoint = dormantEndpoint('/v1/presets', orgDormantReason);
    taskEndpoint = dormantEndpoint('/v1/tasks', orgDormantReason);
    membersEndpoint = dormantEndpoint('/v1/orgs/:orgId/members', orgDormantReason);
  } else {
    const orgConfigs = orgRuntime.orgConfigRepository;
    const presets = orgRuntime.presetRepository;
    const tasks = orgRuntime.taskRepository;
    if (orgConfigs === undefined || presets === undefined || tasks === undefined) {
      // 装配错就该启动失败：半残的挂载面比起不来更难查。
      throw new Error('mount 装配失败：org 运行时未休眠但缺仓储（orgConfig/preset/task）');
    }
    if (membersService === undefined) {
      // 同上：激活态却没有成员服务 = 装配错（否则 members 面会静默变成 503/403 的死端点）。
      throw new Error('mount 装配失败：org 运行时未休眠但缺成员服务（orgMembersService）');
    }
    presetRepository = presets;
    orgConfigEndpoint = new OrgConfigController({ auth: alsSubjectAuth(), repository: orgConfigs });
    presetEndpoint = new PresetController({ auth: alsSubjectAuth(), repository: presets });
    taskEndpoint = new TaskController({ auth: alsSubjectAuth(), repository: tasks });
    // 薄装配：控制器一行不改（`MembersSubject` 与 `MountSubject` 同形，`alsSubjectAuth()` 签名也一致）。
    membersEndpoint = new MembersController({ auth: alsSubjectAuth(), service: membersService });
  }

  /* ── /v1/agents：要仓储（PG）但不该被"缺 ES256 私钥"连坐 ── */
  let agentsEndpoint: IdentityHttpEndpoint;
  let credentialsEndpoint: IdentityHttpEndpoint;
  let agentRepository: IdentityRepository | undefined;
  if (pool === undefined) {
    agentsEndpoint = dormantEndpoint('/v1/agents', orgDormantReason);
    credentialsEndpoint = dormantEndpoint('/v1/agents/:id/credentials', orgDormantReason);
  } else {
    agentRepository = identityRuntime.repository ?? new IdentityRepository(pool);
    agentsEndpoint = new AgentController({ auth: alsSubjectAuth(), repository: agentRepository });
    credentialsEndpoint = new CredentialController({ auth: alsSubjectAuth(), repository: agentRepository });
  }

  /* ── B32-I09：/v1/bootstrap：复用本运行时 org/identity 仓储，不自建池 ── */
  let bootstrapController: BootstrapEndpoint;
  if (pool === undefined) {
    bootstrapController = dormantEndpoint(BOOTSTRAP_PATH, orgDormantReason) as BootstrapEndpoint;
  } else {
    const bootstrapOrgs = orgRuntime.orgConfigRepository;
    const bootstrapAgents = identityRuntime.repository ?? new IdentityRepository(pool);
    if (bootstrapOrgs === undefined) {
      throw new Error('mount 装配失败：引导面缺 org 仓储');
    }
    bootstrapController = new BootstrapController({
      service: new BootstrapService(bootstrapOrgs, bootstrapAgents),
      bootstrapToken: (env.DSH__BOOTSTRAP__TOKEN ?? '').trim(),
    });
  }

  /* ── 平台令牌：验签 + epoch（identity 的 TokenService / RevocationService） ── */
  const verifier = identityRuntime.tokenService;
  const epochs = identityRuntime.revocationService;
  const platformAuthDormantReason = identityRuntime.dormant
    ? 'identity 模块休眠（未配置 ES256 私钥 DSH__IDENTITY__ES256_PRIVATEKEY 或 PG），平台令牌无法验证'
    : 'identity 模块未提供令牌服务';

  const status = (): MountRuntimeStatus => ({
    routes: [...MOUNT_PATHS],
    org: orgRuntime.dormant ? 'dormant' : 'ready',
    identity: identityRuntime.dormant ? 'dormant' : 'ready',
    platformAuth: verifier === undefined ? 'dormant' : 'ready',
    agents: pool === undefined ? 'dormant' : 'ready',
  });

  async function handle(request: MountRequest): Promise<MountHttpResult | null> {
    const rawUrl = request.url === '' ? '/' : request.url;
    const path = rawUrl.split('?')[0] ?? '/';
    const match = matchMountRoute(request.method, path);
    // ① 不归我管 → 让出去。`/mcp`（I46）、`/v1/ticker/fire`（I37）、facade、healthz 全走这条。
    if (match === null) return null;

    const httpRequest = {
      method: request.method,
      path: rawUrl,
      headers: request.headers,
      ...(request.body === undefined ? {} : { body: request.body }),
    };

    // ② 发令牌 / 引导的面自己做鉴权（它们校验门户令牌/服务凭据/引导令牌，不是平台令牌）
    if (match.selfAuth) {
      const endpoint =
        match.route === 'auth-exchange'
          ? identityRuntime.authController
          : match.route === 'auth-token'
            ? identityRuntime.serviceAuthController
            : bootstrapController;
      return endpoint.handleHttp(httpRequest);
    }

    // ③ 平台令牌面
    if (verifier === undefined) return dormantResult(path, platformAuthDormantReason);

    const outcome = await authorizePlatformRequest({
      authorization: request.headers.authorization,
      requiredScope: match.requiredScope,
      verifier: {
        verify: (token: string) => verifier.verify(token),
      },
      ...(epochs === undefined ? {} : { epochs: { epochOf: (id: string) => epochs.epochOf(id) } }),
    });
    if (!outcome.ok) {
      return mountError(outcome.status, outcome.code, outcome.message, outcome.details);
    }

    const endpoint =
      match.route === 'members'
        ? membersEndpoint
        : match.route === 'orgs'
          ? orgConfigEndpoint
          : match.route === 'presets'
            ? presetEndpoint
            : match.route === 'tasks'
              ? taskEndpoint
              : matchCredentialRoute(path) !== null
                ? credentialsEndpoint
                : agentsEndpoint;

    // ④ 主体进 ALS，控制器同步的 auth 端口从那里读（不再验第二遍）
    return runWithSubject(outcome.subject, () => endpoint.handleHttp(httpRequest));
  }

  return { status, handle, presetRepository, agentRepository, bootstrapController, orgMembersService: membersService };
}
