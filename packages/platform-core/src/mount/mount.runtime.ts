/**
 * B29-`I18-挂载` · server 装配收口（纯函数运行时）。
 *
 * 一句话：**把四组框架无关控制器接到真 URL 上，并且只在这里接**。
 *
 * 为什么做成纯函数：装饰器元数据在 esbuild 下会丢（Nest 起不来），所以验收不能靠起 Nest；
 * `createMountRuntime()` 与 Nest 的 provider 是同一个函数，冒烟脚本起个 `node:http` 就能打真 HTTP，
 * 与 I28 `createOrgRuntime` / I18 `createIdentityRuntime` 同一手法——**单测装配 == 运行时装配**。
 *
 * 挂载面（ticker 与 `/mcp` 由 I46 的中间件自己接，见 `route-table.ts` 的说明）：
 *   `/v1/orgs/*` `/v1/orgs/:orgId/members*` `/v1/orgs/:orgId/fourlib/resource*`
 *   `/v1/presets*` `/v1/tasks*` `/v1/agents`          ← 平台令牌（8 词 scope）
 *   `/v1/auth/exchange` `/v1/auth/token`              ← 自己做鉴权（发令牌的地方）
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
import {
  DEFAULT_FOURLIB_CONTEXT_MAX_BYTES,
  DEFAULT_FOURLIB_CONTEXT_MAX_ITEMS,
  FOURLIB_CONTEXT_PATH,
  FOURLIB_CONTEXT_TOKEN_HEADER,
  FourLibContextController,
  type FourLibContextAuthOutcome,
  type FourLibContextAuthPort,
  type FourLibContextControllerOptions,
  type FourLibContextHeaders,
  type FourLibContextLimits,
  type FourLibContextServicePort,
} from '../fourlib/fourlib-context.controller.js';
import {
  FourLibController,
  type FourLibAuditPort,
  type FourLibAuthPort,
  type FourLibSubject,
  type FourLibServicePort,
} from '../fourlib/fourlib.controller.js';
import { FourLibService } from '../fourlib/fourlib.service.js';
import { PgFourLibProvider } from '../fourlib/pg-provider.js';
import { AgentController, type AgentAuditPort, type AgentOwnershipPort } from '../identity/agents.controller.js';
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
import { createSessionPgPool, type PgPoolWithEnd } from '../session/session-binding.js';
import { alsSubjectAuth, authorizePlatformRequest, currentSubject, runWithSubject } from './platform-subject.js';
import { FOURLIB_PATH_PREFIX, MOUNT_PATHS, matchMountRoute } from './route-table.js';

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
  /** 挂载的路径（`MOUNT_PATHS`，B37 起 10 条；启动日志与验收脚本都读这份）。 */
  routes: readonly string[];
  org: MountFaceState;
  identity: MountFaceState;
  /** 平台令牌验签（= identity 的 ES256 私钥）：没有它，除 `/v1/auth/*` 外一律 403。 */
  platformAuth: MountFaceState;
  agents: MountFaceState;
  /** B36-I02：四库面（要 PG；`dormant` 时 `fourLibService` 为 `undefined`）。 */
  fourlib: MountFaceState;
  /**
   * B36-I11：agent 归属登记端口是否接上（= 创建 agent 会不会真登记四库归属）。
   *
   * 这一面单独报状态，是因为它最容易"看起来就绪、实际没接线"：`agents=ready` 但
   * `agentOwnership=dormant` 就是 B35「合入 ≠ 可达」的现场——启动日志里必须能一眼看出。
   */
  agentOwnership: MountFaceState;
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
  /**
   * B36-I02：四库服务实例（休眠 = 无 PG 或装配口没给出实例时 `undefined`）。
   *
   * 与 `orgMembersService` 同款只读槽位：让上层（冒烟、I10 的真机复核）能拿到**同一实例**，
   * 也让"装配出的确实是真实例 / 休眠时确实是 `undefined`"在单测里直接断言（判据 4）。
   */
  fourLibService?: FourLibServicePort;
  /**
   * B36-I11：identity 侧归属登记端口（`AgentOwnershipPort`，与 `AgentController.options.ownership` 同形）。
   *
   * 与 `orgMembersService` / `fourLibService` 同款只读槽位：**同一份实例**同时给了
   * `createIdentityRuntime()` 里的 identity 侧 `agentsController` 与挂载面自己用 ALS 主体重建的
   * `AgentController`（`/v1/agents` 的真实入口是后者）。暴露出来才能断言"端口真的被传进去了"，
   * 而不是靠"测试里注入过"倒推生产也接了线（B35 教训）。
   *
   * 休眠（无 PG）时 `undefined`：那时 `/v1/agents` 回 403，不建池、也不登记归属。
   */
  agentOwnership?: AgentOwnershipPort;
  /** B36-I11：identity 侧审计端口（`record(event)` 形状）；未注入时 `undefined`。 */
  agentAudit?: AgentAuditPort;
  /**
   * B36-I16：释放本运行时**自建**的四库池（`DSH__FOURLIB__PG__URL` 那一份）。
   *
   * org / identity 的池由各自运行时持有，这里绝不代管；休眠态没有四库池，调用即空操作。
   * 重复调用幂等。Nest 侧同款钩子见 `onModuleDestroy`。
   */
  close(): Promise<void>;
  /**
   * B36-I16：Nest 生命周期钩子。provider 实例上的 `onModuleDestroy` 会被框架在关停时调用，
   * 与 `close()` 同一口径——这是 `mount.module.ts`（白名单外）不改一行也能释放四库池的接法。
   */
  onModuleDestroy(): Promise<void>;
}

export interface MountRuntimeDeps {
  /**
   * 建池函数（测试注入假池；生产用 `createSessionPgPool`）。org / identity / 四库各按自己的
   * env 键调一次：**同一个函数 ≠ 同一个池**（B36-I16 起四库面必须有自己的连接串）。
   */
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
  /**
   * B36-I02：四库服务装配口。缺省 = 用**四库面自己的池**（`DSH__FOURLIB__PG__URL`）自建
   * `FourLibService(new PgFourLibProvider(pool))`；传了就以返回值当服务（测试注入桩用，
   * **不改** `FourLibServicePort` 契约），参数永远是四库池，绝不是 org / identity 的池。
   *
   * 返回 `undefined` 表示"该给实例却没给"：激活态下这是装配错，`createMountRuntime()` **装配期抛错**
   * （判据 4 的 fail-closed），不留下静默 503/403 的死端点。
   */
  createFourLibService?: (pool: PgPoolWithEnd) => FourLibServicePort | undefined;
  /**
   * B36-I11：agent 归属登记端口（`AgentOwnershipPort`）。
   *
   * **激活态（有 PG）必须给**：缺了就在 `createMountRuntime()` 装配期抛错（判据 2 的 fail-closed），
   * 因为缺它时 `POST /v1/agents` 会照常 201、`fourlib_assistant_ownership` 却永远 0 行——
   * I03 把端口做成"可选依赖"是**契约**可选（不接线也构造得起来），不是**装配**可选。
   *
   * 生产侧由 `mount.module.ts` 用 `createAgentOwnershipWiring(config)` 建（PG 注册表按组织取），
   * 休眠态不必给（那时 `/v1/agents` 是 403，不建池、不登记）。
   */
  agentOwnership?: AgentOwnershipPort;
  /**
   * B36-I11：identity 侧审计端口（`AgentAuditPort` = `{ record(event) }`）。
   *
   * 与成员面的 `audit`（`OrgMembersAuditPort`，**函数**端口 `(input) => Promise<void>`）形状不同，
   * 混用会在 `this.options.audit.record(...)` 处静默失败（控制器对审计有 try/catch）。
   * 契约本身可选（缺省 = 归属失败不落审计），但生产装配必须给：补偿退役与孤儿态都要留痕。
   */
  agentAudit?: AgentAuditPort;
  /**
   * B36-I07：四库写入审计端口（`FourLibAuditPort`，与成员面的 `audit` 同签名 `(input) => Promise<void>`）。
   *
   * 缺省**回落到 `deps.audit`**：`mount.module.ts` 生产装配给的 `(input) => audit.record(input)` 就是
   * 同一个 `AuditService`、同一张 `audit_events`，没必要为同一件事再开一个注入口。
   * 显式给则以它为准（测试注入桩用）。两者都没有 = 四库写入不落审计（不在这里造假实现）。
   */
  fourLibAudit?: FourLibAuditPort;
}

/* ───────────────────────────── 四库面鉴权 ───────────────────────────── */

/**
 * 四库面的 auth 端口（B36-I02）：与 `alsSubjectAuth()` 同一手法——**只从 ALS 读**，不二次验签。
 *
 * 差异只有主体形状：`FourLibSubject` 比 `MountSubject` 多 `ownerUserId` / `projectId` 两个可选字段，
 * 而平台令牌的 claims 里没有这两个维度（缺省 = 该主体没有对应层的作用域，控制器侧按"只能写自己的层"判）。
 * 所以这里只做 `uid` / `typ` / `orgId` 三个字段的**直译**，不臆造归属。
 *
 * B36-I07：**`scopes` 必须一起透传**。原先是纯丢弃——控制器拿不到 scope 后，B36-I07 的判权
 * （GET 要 `org:read`、POST 要 `org:write`）只能靠 fail-closed 一律 403，正常写入反而全被拦；
 * 而"没有 scopes 就放行"更糟（等于挂载侧一忘，权限就全开）。两个错都别再犯：
 * 控制器侧 fail-closed，装配侧就必须真给值（`toControllerScopes(verified.scope)` 已经在这里翻译好）。
 */
export function fourLibSubjectAuth(): FourLibAuthPort {
  return {
    authorize() {
      const subject = currentSubject();
      if (subject === null) {
        return { ok: false, status: 401, code: 'UNAUTHORIZED', message: '缺少有效凭据' };
      }
      const translated: FourLibSubject = {
        uid: subject.uid,
        typ: subject.typ,
        // 复制一份：ALS 里的主体是共享对象，控制器不该能改到中间件的账
        scopes: [...subject.scopes],
        ...(subject.orgId === undefined ? {} : { orgId: subject.orgId }),
      };
      return { ok: true, subject: translated };
    },
  };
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

/** 四库池上限：`DSH__FOURLIB__PG__POOLMAX`（与 `config.loader` 的 `fourlib.pg.poolMax` 同键），缺省 5。 */
function readFourLibPoolMax(env: Record<string, string | undefined>): number {
  const raw = Number((env.DSH__FOURLIB__PG__POOLMAX ?? '5').trim());
  return Number.isFinite(raw) && raw > 0 ? raw : 5;
}

/**
 * 四库上下文端点的上限（B37-I06）：`DSH__FOURLIB__CONTEXT__MAX_ITEMS` / `DSH__FOURLIB__CONTEXT__MAX_BYTES`。
 * env 直读，precedent 同 `readFourLibPoolMax`（不经 `config.loader.ts`——那不在本条白名单）。缺省/非法回落常量。
 */
function readFourLibContextLimits(env: Record<string, string | undefined>): FourLibContextLimits {
  const items = Number((env.DSH__FOURLIB__CONTEXT__MAX_ITEMS ?? '').trim());
  const bytes = Number((env.DSH__FOURLIB__CONTEXT__MAX_BYTES ?? '').trim());
  return {
    maxItemsPerBlock: Number.isFinite(items) && items > 0 ? Math.floor(items) : DEFAULT_FOURLIB_CONTEXT_MAX_ITEMS,
    maxBytes: Number.isFinite(bytes) && bytes > 0 ? Math.floor(bytes) : DEFAULT_FOURLIB_CONTEXT_MAX_BYTES,
  };
}

function headerValue(headers: FourLibContextHeaders, name: string): string | undefined {
  const direct = headers[name];
  if (direct !== undefined) return direct;
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
}

/**
 * 服务令牌提取（B37-I06）：`Authorization: Bearer <token>`（优先）或 `X-Dsh-Service-Token: <token>`。
 * 两者都是**同一枚平台令牌**（ES256 JWT）。与 butler `/mcp` 的 header 口径一致。
 */
function extractFourLibContextToken(headers: FourLibContextHeaders): string | undefined {
  const auth = headerValue(headers, 'authorization');
  if (auth !== undefined && auth.trim() !== '') {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (match !== null) return (match[1] ?? '').trim();
  }
  const direct = headerValue(headers, FOURLIB_CONTEXT_TOKEN_HEADER);
  return direct !== undefined && direct.trim() !== '' ? direct.trim() : undefined;
}

/* ───────────────────────────── 装配 ───────────────────────────── */

/**
 * 纯函数装配：给定 env，返回 `MOUNT_PATHS`（B37 起 10 条）的挂载运行时。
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
    deps.createPool === undefined && deps.now === undefined && deps.agentOwnership === undefined && deps.agentAudit === undefined
      ? {}
      : {
          ...(deps.createPool === undefined ? {} : { createPool: deps.createPool }),
          ...(deps.now === undefined ? {} : { now: deps.now }),
          // B36-I11：identity 侧那份 `agentsController` 也接上同两个端口（挂载面自己的那份在下面）
          ...(deps.agentOwnership === undefined ? {} : { ownership: deps.agentOwnership }),
          ...(deps.agentAudit === undefined ? {} : { audit: deps.agentAudit }),
        },
  );

  // 一份连接池给两边用（org 与 identity 读的是同一个 `DSH__SESSION__PG__URL`，建两个池纯浪费）
  const pool = orgRuntime.pool ?? identityRuntime.pool;

  /*
   * B36-I16（P0）：四库面**必须用自己的池**——`DSH__FOURLIB__PG__URL`，与 `GatewayModule` 的
   * `FOURLIB_POOL` 同源同键。原先把上面那份 `pool` 直接交给 `PgFourLibProvider`，现网
   * `DSH__ORG__PG__URL` / `DSH__IDENTITY__PG__URL` 都指向 `/dsh`，而四库表在独立的 `/dsh_fourlib`，
   * 于是每条四库请求都撞 `relation "fourlib_resources" does not exist` → 503。
   *
   * 休眠口径不变：没配四库连接串就不建池、四库端点仍 fail-closed 403。
   */
  const fourLibEnabledRaw = (env.DSH__FOURLIB__PG__ENABLED ?? '').trim().toLowerCase();
  const fourLibEnabled = fourLibEnabledRaw === 'true' || fourLibEnabledRaw === '1';
  const fourLibUrl = (env.DSH__FOURLIB__PG__URL ?? '').trim();
  if (fourLibEnabled && fourLibUrl === '') {
    // 与 `identity.module.ts` 的 `createAgentOwnershipWiring()`（:180-186）同一口径：
    // 开了四库 PG 却没有连接串 → 装配期抛错，绝不静默回落到 org / identity 的库（那正是本缺陷）。
    throw new Error(
      '四库面装配失败：DSH__FOURLIB__PG__ENABLED=true 但未注入 DSH__FOURLIB__PG__URL' +
        '——禁止复用 org/identity 的池（fail-closed，拒绝启动）',
    );
  }
  const fourLibPool: PgPoolWithEnd | undefined =
    fourLibUrl === ''
      ? undefined
      : (deps.createPool ?? createSessionPgPool)(fourLibUrl, readFourLibPoolMax(env));
  let fourLibPoolClosed = false;
  async function close(): Promise<void> {
    if (fourLibPool === undefined || fourLibPoolClosed) return;
    fourLibPoolClosed = true;
    await fourLibPool.end();
  }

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
  // B36-I11：真正交给 `/v1/agents` 的归属端口（下面两处共用同一份实例）
  let agentOwnership: AgentOwnershipPort | undefined;
  if (pool === undefined) {
    agentsEndpoint = dormantEndpoint('/v1/agents', orgDormantReason);
    credentialsEndpoint = dormantEndpoint('/v1/agents/:id/credentials', orgDormantReason);
  } else {
    agentRepository = identityRuntime.repository ?? new IdentityRepository(pool);
    if (deps.agentOwnership === undefined) {
      // 判据 2：激活态缺归属端口 = 装配错（`registerOwnership` 会静默跳过 → 201 但归属表 0 行）。
      // 与"org 激活缺仓储"、"fourlib 激活缺服务"同一条口径：半残的写面比起不来更难查。
      throw new Error(
        'mount 装配失败：agent 面激活但缺归属登记端口（ownership）' +
          '——创建 agent 将不登记四库归属（fail-closed；生产由 mount.module 注入 createAgentOwnershipWiring）',
      );
    }
    const resolvedOwnership = deps.agentOwnership;
    agentOwnership = resolvedOwnership;
    agentsEndpoint = new AgentController({
      auth: alsSubjectAuth(),
      repository: agentRepository,
      ownership: resolvedOwnership,
      ...(deps.agentAudit === undefined ? {} : { audit: deps.agentAudit }),
    });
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

  /* ── B36-I02：/v1/orgs/:orgId/fourlib/resource：要 PG；休眠态**不建服务**，只留 fail-closed 403 ── */
  let fourLibEndpoint: IdentityHttpEndpoint;
  let fourLibService: FourLibServicePort | undefined;
  // B36-I07：四库写入审计端口（`deps.audit` 与 `FourLibAuditPort` 同签名，缺省复用同一份真适配）
  const fourLibAudit: FourLibAuditPort | undefined = deps.fourLibAudit ?? deps.audit;
  if (fourLibPool === undefined) {
    // 判据 3：休眠态（没配 `DSH__FOURLIB__PG__URL`）不建池、不 new 服务、槽位 `undefined`，
    // 端点回 403 FORBIDDEN（不是 404）。
    fourLibEndpoint = dormantEndpoint(FOURLIB_PATH_PREFIX, '未配置四库 PG（DSH__FOURLIB__PG__URL）');
  } else {
    // 缺省自建：`PgFourLibProvider` **不绑组织**——租户维度随请求走（写带 `input.orgId`、读带
    // `selector.orgId`，见 fourlib/merge.ts 的租户透传），所以一份实例可服务所有组织，不能在这里钉死。
    // 判据 1/2：参数是**四库自己的池**（`DSH__FOURLIB__PG__URL` 建出来的那份），不是 `pool`。
    fourLibService = (deps.createFourLibService ?? ((p) => new FourLibService(new PgFourLibProvider(p))))(fourLibPool);
    if (fourLibService === undefined) {
      // 判据 4 后半：激活态缺服务 = 装配错，装配期抛错（fail-closed，不留静默死端点）。
      throw new Error('mount 装配失败：四库面激活但缺服务（fourLibService）');
    }
    fourLibEndpoint = new FourLibController({
      auth: fourLibSubjectAuth(),
      service: fourLibService,
      // B36-I07 判据 3/4：写入审计。缺省复用成员面那一个（同一个 `AuditService.record` 适配），
      // 否则"单测里审计条条通、生产里一条不落"——那正是 B35 已经踩过的"合入 ≠ 可达"。
      ...(fourLibAudit === undefined ? {} : { audit: fourLibAudit }),
    });
  }

  /* ── 平台令牌：验签 + epoch（identity 的 TokenService / RevocationService） ── */
  const verifier = identityRuntime.tokenService;
  const epochs = identityRuntime.revocationService;
  const platformAuthDormantReason = identityRuntime.dormant
    ? 'identity 模块休眠（未配置 ES256 私钥 DSH__IDENTITY__ES256_PRIVATEKEY 或 PG），平台令牌无法验证'
    : 'identity 模块未提供令牌服务';

  /* ── B37-I06：`GET /v1/fourlib/context`（四库上下文合并视图，引擎内插件回连） ── */
  // 端点自己做**服务令牌**校验（授权头两选一），orgId 从平台令牌 claims 取（判据 0 = A）。
  // 四库服务缺 `resolveParams`（休眠 / 只注入了写读端口桩）时按休眠处理，绝不留静默半残端点。
  let fourLibContextEndpoint: IdentityHttpEndpoint;
  const contextService =
    fourLibService === undefined
      ? undefined
      : (fourLibService as unknown as Partial<FourLibContextServicePort> & FourLibServicePort);
  if (contextService === undefined || typeof contextService.resolveParams !== 'function') {
    fourLibContextEndpoint = dormantEndpoint(FOURLIB_CONTEXT_PATH, '未配置四库 PG（DSH__FOURLIB__PG__URL）');
  } else {
    const fourLibContextAuth: FourLibContextAuthPort = {
      async authorize(headers): Promise<FourLibContextAuthOutcome> {
        const token = extractFourLibContextToken(headers);
        if (token === undefined) {
          return { ok: false, status: 401, code: 'UNAUTHORIZED', message: '缺少服务令牌（Authorization: Bearer 或 X-Dsh-Service-Token）' };
        }
        // 令牌验签器未配置 ⇒ 401（fail-closed；不是"免鉴权"）。
        if (verifier === undefined) {
          return { ok: false, status: 401, code: 'TOKEN_MISCONFIGURED', message: '平台令牌验签未配置（缺 DSH__IDENTITY__ES256_PRIVATEKEY），一律拒绝' };
        }
        const outcome = await authorizePlatformRequest({
          authorization: `Bearer ${token}`,
          // scope 判在控制器层做**分级放行**（有 scope 必含 org:read、无 scope 放行并审计 scope_absent），
          // 挂载侧不预判（requiredScope:null），仍走验签 + epoch。依据见控制器文件头。
          requiredScope: null,
          verifier: { verify: (t: string) => verifier.verify(t) },
          ...(epochs === undefined ? {} : { epochs: { epochOf: (id: string) => epochs.epochOf(id) } }),
        });
        if (!outcome.ok) {
          return { ok: false, status: 401, code: 'UNAUTHORIZED', message: outcome.message };
        }
        const claims = outcome.claims;
        return {
          ok: true,
          claims: {
            orgId: claims.orgId,
            actorType: claims.actorType,
            subject: claims.subject,
            // scope 交给控制器做**分级放行**（有则必含 org:read，无则放行并审计 scope_absent）。
            scope: [...claims.scope],
            // A 下只有 `act=user` 能直译出 user 层；service / agent 档不下放 user（降级口径，见文件头）。
            ...(claims.actorType === 'user' ? { userId: claims.subject } : {}),
          },
        };
      },
    };
    const options: FourLibContextControllerOptions = {
      auth: fourLibContextAuth,
      service: contextService as unknown as FourLibContextServicePort,
      limits: readFourLibContextLimits(env),
      ...(fourLibAudit === undefined ? {} : { audit: fourLibAudit }),
    };
    fourLibContextEndpoint = new FourLibContextController(options);
  }

  const status = (): MountRuntimeStatus => ({
    routes: [...MOUNT_PATHS],
    org: orgRuntime.dormant ? 'dormant' : 'ready',
    identity: identityRuntime.dormant ? 'dormant' : 'ready',
    platformAuth: verifier === undefined ? 'dormant' : 'ready',
    agents: pool === undefined ? 'dormant' : 'ready',
    fourlib: fourLibService === undefined ? 'dormant' : 'ready',
    agentOwnership: agentOwnership === undefined ? 'dormant' : 'ready',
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

    // ② 发令牌 / 引导 / 四库上下文的面自己做鉴权（不是挂载侧的平台令牌 scope 预判）
    if (match.selfAuth) {
      const endpoint =
        match.route === 'auth-exchange'
          ? identityRuntime.authController
          : match.route === 'auth-token'
            ? identityRuntime.serviceAuthController
            : match.route === 'fourlib-context'
              ? fourLibContextEndpoint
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
        : match.route === 'fourlib'
          ? fourLibEndpoint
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

  return {
    status,
    handle,
    // B36-I16 判据 4：只释放本运行时自建的四库池；org / identity 的池不归这里管。
    close,
    onModuleDestroy: close,
    presetRepository,
    agentRepository,
    bootstrapController,
    orgMembersService: membersService,
    // 只在有值时挂上去（`exactOptionalPropertyTypes` 下不塞显式 `undefined`）
    ...(fourLibService === undefined ? {} : { fourLibService }),
    ...(agentOwnership === undefined ? {} : { agentOwnership }),
    ...(deps.agentAudit === undefined ? {} : { agentAudit: deps.agentAudit }),
  };
}
