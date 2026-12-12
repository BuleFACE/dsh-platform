/**
 * B29-I28 · org 模块装配（组织配置 / 预设 / 任务 / 日程四个仓储 + 三个 HTTP 控制器）。
 * B35-I01 · 追加第五个仓储 `org_node`（R1-01 组织实体），并**一次把 W1 的 members / project 注入位挖好**：
 *   W1 的 I02（members.service）与 I03（project.repository）按批次规则**不得改本文件**，
 *   所以 token、`OrgRuntime` 字段、Nest provider 与 exports 全在这里预置；它们只需在自己的工厂里
 *   从 `createOrgRuntime` 的返回值把槽位填上（或就地收窄类型），装配面不再二次改动。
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
 */

import { Injectable, Logger, Module, OnModuleInit } from '@nestjs/common';
import { createSessionPgPool, type PgPoolWithEnd } from '../session/session-binding.js';
import {
  ORG_CONFIG_PATH_PREFIX,
  OrgConfigController,
  staticOrgConfigTokenAuth,
  type OrgConfigSubject,
} from './org-config.controller.js';
import { ORG_CONFIG_REPOSITORY, OrgConfigRepository } from './org-config.repository.js';
import { ORG_NODE_REPOSITORY, OrgNodeRepository } from './org-node.repository.js';
import { PRESETS_PATH, PresetController, staticPresetTokenAuth, type PresetSubject } from './preset.controller.js';
import { PRESET_REPOSITORY, PresetRepository } from './preset.repository.js';
import { SCHEDULE_REPOSITORY, ScheduleRepository } from './schedule.repository.js';
import { TASKS_PATH, TaskController, staticTaskTokenAuth, type TaskSubject } from './task.controller.js';
import { TaskRepository } from './task.repository.js';

/** 任务仓储没有自己的 DI token（I24 只导出了类），装配侧补一个。 */
export const TASK_REPOSITORY = 'TASK_REPOSITORY';
/**
 * W1 预留注入位（B35-I02 的成员服务 / B35-I03 的项目仓储）。
 *
 * 为什么要现在建：I02/I03 的白名单里没有 `org.module.ts`，装配面必须由本条一次性挖好。
 * 槽位默认空（`undefined`）——未接线的包不因为"多了个洞"而改行为，接线方填上即生效。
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
   * W1 预留槽（B35-I02）：成员服务实例，由 I02 接线时填入。
   * 类型故意留 `unknown`——`members.service.ts` 本条时尚不存在，写死一个接口等于替 I02 定契约；
   * I02 在自己的 provider 工厂里就地收窄（`runtime.orgMembersService as MembersService`）即可，
   * 不需要回来改本文件。默认 `undefined` = 未接线。
   */
  orgMembersService?: unknown;
  /**
   * W1 预留槽（B35-I03）：项目仓储实例，由 I03 接线时填入。口径同上（未接线时 `undefined`）。
   */
  projectRepository?: unknown;
}

export interface OrgRuntimeDeps {
  /** 建池函数（测试注入假池；生产用 `createSessionPgPool`）。 */
  createPool?: (connectionString: string, poolMax: number) => PgPoolWithEnd;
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
 * 纯函数装配：给定 env 与建池函数，返回五个仓储 + 三个控制器（W1 的两个槽位默认空）。
 *
 * 拆成纯函数是为了让「没有 PG 就不建东西」「没配令牌就 401」这两条能在单测里直接断言，
 * 不必起 Nest；Nest 侧 provider 全部从它派生。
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

  return {
    dormant: false,
    pool,
    orgConfigRepository,
    orgNodeRepository,
    presetRepository,
    taskRepository,
    scheduleRepository,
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
    this.log.log(`org 模块已装配：仓储 5（org_config/org_node/preset/task/schedule），控制器 3 → ${routes}`);
  }
}

@Module({
  providers: [
    { provide: ORG_RUNTIME, useFactory: (): OrgRuntime => createOrgRuntime() },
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
    // W1 预留位（I02/I03 只填 runtime 槽位，不改这里）：未接线时解析为 undefined，与休眠口径一致。
    {
      provide: ORG_MEMBERS_SERVICE,
      inject: [ORG_RUNTIME],
      useFactory: (runtime: OrgRuntime): unknown => runtime.orgMembersService,
    },
    {
      provide: PROJECT_REPOSITORY,
      inject: [ORG_RUNTIME],
      useFactory: (runtime: OrgRuntime): unknown => runtime.projectRepository,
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
