/**
 * B29-I28 · org 模块装配（组织配置 / 预设 / 任务 / 日程四个仓储 + 三个 HTTP 控制器）。
 * B35-I01 · 追加第五个仓储 `org_node`（R1-01 组织实体），并预置 W1 的 members / project 两个注入位。
 * B35-I11 · **把两个注入位真正接线**（Closes #387）：激活态下 `createOrgRuntime` 用同一个池调用 I02 的
 *   `createOrgMembersService` 与 I03 的 `createProjectAccess`，把返回值放进返回对象，provider 不再恒 `undefined`。
 *   更正 I01 当时的错误假设：那句"由 I02/I03 在自己的 provider 工厂里填槽"不成立——工厂就在本文件，
 *   它们改不到，所以槽位当时只能恒 `undefined`，必须由本条在 `createOrgRuntime` 里真建实例。
 *
 * 装配口径：
 * - **休眠优先**：没有 PG 连接串时整个模块不建池、不建仓储、不建控制器，`OrgRuntime.dormant = true`，
 *   装配本身零副作用（与 `SessionModule` 的 PG 仓储同一套做法）。
 * - **连接串** `DSH__ORG__PG__URL`，缺省回落到 `DSH__SESSION__PG__URL`（dsh23 只有一套 PG）。
 * - **控制器不是 Nest `@Controller`**：它们是自包含的 `handleHttp(request)`（I21/I23/I25 的约定），
 *   所以这里按「类 token + factory」提供，HTTP 挂载点留给上层（app.module / server 侧）接。
 * - **鉴权仍是静态令牌端口**（`static*TokenAuth`）：一个 `DSH__ORG__TOKEN` 同时喂三个控制器，
 *   主体 `uid` 取 `DSH__ORG__UID`（缺省 `u-org-admin`）、`orgId` 取 `DSH__ORG__ORGID`（缺省不绑组织，
 *   即服务主体语义）、`scopes` 给全六项。**令牌未配置 → 每个控制器都 fail-closed 401**，不会裸奔。
 * - **唯一装配入口是 `createOrgRuntime`**：Nest 侧 provider 全部从它派生，保证"单测断言的装配"与
 *   "运行时装配"是同一份代码。平台令牌落地后只需把 `static*TokenAuth` 换成真校验器，控制器不动。
 * - **成员操作审计（B35-I14）**：`ORG_RUNTIME` provider 注入既有 `AuditService`，经
 *   `(input) => audit.record(input)` 适配成 `OrgMembersAuditPort`（函数签名）交给成员服务；
 *   `invite` / `changeRole` / `remove` 各落一条带顶层 `orgId` 的审计。审计失败只观测、不影响业务。
 */

import { Injectable, Logger, Module, OnModuleInit } from '@nestjs/common';
import { AuditService } from '../audit/audit.service.js';
import { createSessionPgPool, type PgPoolWithEnd } from '../session/session-binding.js';
import {
  ORG_CONFIG_PATH_PREFIX,
  OrgConfigController,
  staticOrgConfigTokenAuth,
  type OrgConfigSubject,
} from './org-config.controller.js';
import {
  createOrgMembersService,
  type OrgMembersAuditPort,
  type OrgMembersService,
} from './members.service.js';
import { ORG_CONFIG_REPOSITORY, OrgConfigRepository } from './org-config.repository.js';
import { ORG_NODE_REPOSITORY, OrgNodeRepository } from './org-node.repository.js';
import { PRESETS_PATH, PresetController, staticPresetTokenAuth, type PresetSubject } from './preset.controller.js';
import { PRESET_REPOSITORY, PresetRepository } from './preset.repository.js';
import { createProjectAccess, type ProjectRbacGuard, type ProjectRepository } from './project.repository.js';
import { SCHEDULE_REPOSITORY, ScheduleRepository } from './schedule.repository.js';
import { TASKS_PATH, TaskController, staticTaskTokenAuth, type TaskSubject } from './task.controller.js';
import { TaskRepository } from './task.repository.js';

/** 任务仓储没有自己的 DI token（I24 只导出了类），装配侧补一个。 */
export const TASK_REPOSITORY = 'TASK_REPOSITORY';
/**
 * W1 预留注入位（B35-I02 的成员服务 / B35-I03 的项目仓储）。
 *
 * 为什么要现在建：I02/I03 的白名单里没有 `org.module.ts`，装配面必须由本条一次性挖好。
 * B35-I11 已按此把两个槽位填实（见 `createOrgRuntime`）：激活态是真实例，休眠态仍 `undefined`。
 */
export const ORG_MEMBERS_SERVICE = 'ORG_MEMBERS_SERVICE';
export const PROJECT_REPOSITORY = 'PROJECT_REPOSITORY';
/** org 运行时连接池 token。 */
export const ORG_PG_POOL = 'ORG_PG_POOL';
/** 装配结果 token（休眠时也提供一个 `{dormant:true}`）。 */
export const ORG_RUNTIME = 'ORG_RUNTIME';
/** 三个控制器的类 token（供上层挂 HTTP 时按 token 取）。 */
export const ORG_CONFIG_CONTROLLER = 'ORG_CONFIG_CONTROLLER';
export const PRESET_CONTROLLER = 'PRESET_CONTROLLER';
export const TASK_CONTROLLER = 'TASK_CONTROLLER';

/** 三个面需要的全部 scope：一个演示令牌同时够用，避免装配期就得配三份。 */
export const ORG_SCOPES = [
  'org:read',
  'org:write',
  'preset:read',
  'preset:write',
  'task:read',
  'task:write',
] as const;

export interface OrgAuthEnv {
  /** 未配置时 `undefined` → 三个控制器一律 401（fail-closed）。 */
  token: string | undefined;
  uid: string;
  /** 未配置 → 主体不绑组织（服务主体语义）；配了则跨 org 一律 403。 */
  orgId: string | undefined;
}

/**
 * B35-I11 · 项目面的一对实例（I03 的 `createProjectAccess(pool)` 返回值，原样保存）。
 *
 * 为什么不拆成两个字段：I03 的工厂返回二元组，且**守卫与仓储共用同一个 `ProjectRepository` 实例**
 * （守卫要读仓储写的 `project_member` 行）。拆开保存就得在这里自己 `new ProjectRbacGuard(repository)`，
 * 多一处"谁负责共享实例"的隐式约定；原样存二元组，`guard.store === repository` 由 I03 的工厂保证。
 */
export interface OrgProjectAccess {
  repository: ProjectRepository;
  guard: ProjectRbacGuard;
}

export interface OrgRuntime {
  dormant: boolean;
  pool?: PgPoolWithEnd;
  orgConfigRepository?: OrgConfigRepository;
  /** B35-I01 · 组织实体仓储（org_node）。 */
  orgNodeRepository?: OrgNodeRepository;
  presetRepository?: PresetRepository;
  taskRepository?: TaskRepository;
  scheduleRepository?: ScheduleRepository;
  orgConfigController?: OrgConfigController;
  presetController?: PresetController;
  taskController?: TaskController;
  /**
   * B35-I11 · 成员服务实例（I02 的 `createOrgMembersService({ pool, audit })`），激活态必有、休眠态无。
   * `audit` 由 Nest 侧 `ORG_RUNTIME` provider 注入**既有** `AuditService`（B35-I14）——取 DI 里那一份，
   * 不在装配处 `new AuditService(...)`（那才是伪造审计）。纯函数调用方（单测）不传 → I02 的契约是
   * "不注入 = 不写审计"，绝不 fake。
   */
  orgMembersService?: OrgMembersService;
  /**
   * B35-I11 · 项目仓储 + RBAC 守卫（I03 的 `createProjectAccess(pool)`）。
   * 字段名取 `projectAccess` 而非 `projectRepository`：工厂返回的是**二元组**，塞进一个叫"仓储"的
   * 字段会误导后来人；Nest 侧 `PROJECT_REPOSITORY` token 仍只吐 `.repository`，语义与名字一致。
   */
  projectAccess?: OrgProjectAccess;
}

export interface OrgRuntimeDeps {
  /** 建池函数（测试注入假池；生产用 `createSessionPgPool`）。 */
  createPool?: (connectionString: string, poolMax: number) => PgPoolWithEnd;
  /**
   * 成员变更的审计端口（B35-I11 装入 / B35-I14 接真实例）：Nest 侧由 `ORG_RUNTIME` provider 传入既有
   * `AuditService` 的 `record` 适配函数，见该 provider 的 `useFactory`。
   *
   * 为什么端口是**函数**而不是 `AuditService` 实例：`OrgMembersAuditPort`（members.service.ts:211）的
   * 签名是 `(input: AuditEventInput) => Promise<void>`，服务内部按 `this.audit(event)` 调用。直接把实例
   * 塞进来会在运行时抛 `TypeError: this.audit is not a function`，而 `writeAudit` 的 try/catch 会把它
   * 静默吞掉 —— 表现为"接线看起来成了、实际零审计"。所以装配侧必须显式适配成函数。
   *
   * 纯函数调用方（单测）不传 → 成员服务不写审计（I02 契约），这里绝不造假的审计实现。
   */
  audit?: OrgMembersAuditPort;
}

/** 从 env 读静态令牌三件套；空串视为"未配置"，除 trim 外不做任何加工。 */
export function readOrgAuthEnv(env: Record<string, string | undefined>): OrgAuthEnv {
  const rawToken = (env.DSH__ORG__TOKEN ?? '').trim();
  const uid = (env.DSH__ORG__UID ?? '').trim() || 'u-org-admin';
  const orgId = (env.DSH__ORG__ORGID ?? '').trim();
  return {
    token: rawToken === '' ? undefined : rawToken,
    uid,
    orgId: orgId === '' ? undefined : orgId,
  };
}

/**
 * 纯函数装配：给定 env 与建池函数，返回五个仓储 + 三个控制器 + W1 的成员服务与项目面（B35-I11）。
 *
 * 拆成纯函数是为了让「没有 PG 就不建东西」「没配令牌就 401」这两条能在单测里直接断言，
 * 不必起 Nest；Nest 侧 provider 全部从它派生。
 * 休眠口径不变：`url === ''` 时在函数开头就返回 `{ dormant: true }`，**一个实例都不建**
 * （含本条新增的两个槽位，它们此时仍是 `undefined`）。
 */
export function createOrgRuntime(
  env: Record<string, string | undefined> = process.env,
  deps: OrgRuntimeDeps = {},
): OrgRuntime {
  const url = (env.DSH__ORG__PG__URL ?? env.DSH__SESSION__PG__URL ?? '').trim();
  if (url === '') return { dormant: true };

  const rawPoolMax = Number((env.DSH__ORG__PG__POOLMAX ?? env.DSH__SESSION__PG__POOLMAX ?? '5').trim());
  const poolMax = Number.isFinite(rawPoolMax) && rawPoolMax > 0 ? rawPoolMax : 5;
  const pool = (deps.createPool ?? createSessionPgPool)(url, poolMax);

  const auth = readOrgAuthEnv(env);
  const base = {
    uid: auth.uid,
    scopes: [...ORG_SCOPES] as string[],
    typ: 'user' as const,
    ...(auth.orgId === undefined ? {} : { orgId: auth.orgId }),
  };
  const orgSubject: OrgConfigSubject = { ...base };
  const presetSubject: PresetSubject = { ...base };
  const taskSubject: TaskSubject = { ...base };

  const orgConfigRepository = new OrgConfigRepository(pool);
  const orgNodeRepository = new OrgNodeRepository(pool);
  const presetRepository = new PresetRepository(pool);
  const taskRepository = new TaskRepository(pool);
  const scheduleRepository = new ScheduleRepository(pool);

  // B35-I11 · W1 两个槽位：与既有五个仓储共用同一个池（守卫/成员存储都挂在它上面）。
  // B35-I14 · audit 由 Nest 侧注入（既有 AuditService 适配成端口函数）；纯函数调用方不传 → 不写审计。
  // 放在休眠早退之后，所以休眠态永远走不到这里 —— 「没有 PG 就什么都不建」的口径不变。
  const orgMembersService = createOrgMembersService({
    pool,
    ...(deps.audit === undefined ? {} : { audit: deps.audit }),
  });
  const projectAccess = createProjectAccess(pool);

  return {
    dormant: false,
    pool,
    orgConfigRepository,
    orgNodeRepository,
    presetRepository,
    taskRepository,
    scheduleRepository,
    orgMembersService,
    projectAccess,
    orgConfigController: new OrgConfigController({
      auth: staticOrgConfigTokenAuth({ token: auth.token, subject: orgSubject }),
      repository: orgConfigRepository,
    }),
    presetController: new PresetController({
      auth: staticPresetTokenAuth({ token: auth.token, subject: presetSubject }),
      repository: presetRepository,
    }),
    taskController: new TaskController({
      auth: staticTaskTokenAuth({ token: auth.token, subject: taskSubject }),
      repository: taskRepository,
    }),
  };
}

/** 装配期自检：休眠或激活各打一行（不打印令牌，只打路由）。 */
@Injectable()
export class OrgBootstrap implements OnModuleInit {
  private readonly log = new Logger(OrgBootstrap.name);

  constructor(private readonly runtime: OrgRuntime) {}

  onModuleInit(): void {
    if (this.runtime.dormant) {
      this.log.log('org 模块休眠（DSH__ORG__PG__URL / DSH__SESSION__PG__URL 均未配置）');
      return;
    }
    const routes = [ORG_CONFIG_PATH_PREFIX, PRESETS_PATH, TASKS_PATH].join(' ');
    this.log.log(
      `org 模块已装配：仓储 5（org_config/org_node/preset/task/schedule）、成员服务 1、项目仓储 1（含 RBAC 守卫），控制器 3 → ${routes}`,
    );
  }
}

@Module({
  providers: [
    {
      provide: ORG_RUNTIME,
      // B35-I14 · 审计端口注入 DI 里**既有**的 `AuditService`（`AuditModule` 是 @Global 且 exports 了它，
      // 故此处不需要 `imports: [AuditModule]`）。严禁在这里 `new AuditService(...)`：那等于伪造审计。
      inject: [AuditService],
      // `OrgMembersAuditPort` 是函数签名，这里把既有实例的 `record` 绑上去（不是鸭子类型假对象）。
      useFactory: (audit: AuditService): OrgRuntime =>
        createOrgRuntime(process.env, { audit: (input) => audit.record(input) }),
    },
    {
      provide: ORG_PG_POOL,
      inject: [ORG_RUNTIME],
      useFactory: (runtime: OrgRuntime): PgPoolWithEnd | undefined => runtime.pool,
    },
    {
      provide: ORG_CONFIG_REPOSITORY,
      inject: [ORG_RUNTIME],
      useFactory: (runtime: OrgRuntime): OrgConfigRepository | undefined => runtime.orgConfigRepository,
    },
    {
      provide: ORG_NODE_REPOSITORY,
      inject: [ORG_RUNTIME],
      useFactory: (runtime: OrgRuntime): OrgNodeRepository | undefined => runtime.orgNodeRepository,
    },
    // W1 两个槽位（B35-I11 已接线）：实例在 `createOrgRuntime` 激活态里建好并随 runtime 返回；
    // 休眠态 runtime 没有这两个字段 → 这里解析为 `undefined`，与其余仓储同一口径。
    {
      provide: ORG_MEMBERS_SERVICE,
      inject: [ORG_RUNTIME],
      useFactory: (runtime: OrgRuntime): OrgMembersService | undefined => runtime.orgMembersService,
    },
    {
      provide: PROJECT_REPOSITORY,
      inject: [ORG_RUNTIME],
      useFactory: (runtime: OrgRuntime): ProjectRepository | undefined => runtime.projectAccess?.repository,
    },
    {
      provide: PRESET_REPOSITORY,
      inject: [ORG_RUNTIME],
      useFactory: (runtime: OrgRuntime): PresetRepository | undefined => runtime.presetRepository,
    },
    {
      provide: TASK_REPOSITORY,
      inject: [ORG_RUNTIME],
      useFactory: (runtime: OrgRuntime): TaskRepository | undefined => runtime.taskRepository,
    },
    {
      provide: SCHEDULE_REPOSITORY,
      inject: [ORG_RUNTIME],
      useFactory: (runtime: OrgRuntime): ScheduleRepository | undefined => runtime.scheduleRepository,
    },
    {
      provide: ORG_CONFIG_CONTROLLER,
      inject: [ORG_RUNTIME],
      useFactory: (runtime: OrgRuntime): OrgConfigController | undefined => runtime.orgConfigController,
    },
    {
      provide: PRESET_CONTROLLER,
      inject: [ORG_RUNTIME],
      useFactory: (runtime: OrgRuntime): PresetController | undefined => runtime.presetController,
    },
    {
      provide: TASK_CONTROLLER,
      inject: [ORG_RUNTIME],
      useFactory: (runtime: OrgRuntime): TaskController | undefined => runtime.taskController,
    },
    OrgBootstrap,
  ],
  exports: [
    ORG_RUNTIME,
    ORG_PG_POOL,
    ORG_CONFIG_REPOSITORY,
    ORG_NODE_REPOSITORY,
    ORG_MEMBERS_SERVICE,
    PROJECT_REPOSITORY,
    PRESET_REPOSITORY,
    TASK_REPOSITORY,
    SCHEDULE_REPOSITORY,
    ORG_CONFIG_CONTROLLER,
    PRESET_CONTROLLER,
    TASK_CONTROLLER,
  ],
})
export class OrgModule {}
