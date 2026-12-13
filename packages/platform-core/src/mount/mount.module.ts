/**
 * B29-`I18-挂载` · Nest 侧薄壳：一个 provider + 一个中间件。
 *
 * 分工写死：**装配全在 `createMountRuntime()`（纯函数）里**，这里只做三件 Nest 才能做的事——
 * 拿 DI 值、从 `IncomingMessage` 读 body、把结果写回 `ServerResponse`。所以这条路径的单测与真机
 * 验收走的是同一个函数，Nest 装配出问题不会伪装成"业务对了"。
 *
 * 为什么用中间件而不是 `@Controller`：四个面的控制器都是**框架无关**的（I21/I23/I25/I16 口径），
 * 再裹一层 Nest 装饰器就要把 body 解析、错误信封、路由匹配重写一遍，等于两份真相。
 * 与 I46 的 `/mcp` 同款做法，也避免改 `main.ts`（那是 I60 的白名单）。
 */

import {
  Inject,
  Injectable,
  Logger,
  Module,
  type MiddlewareConsumer,
  type NestMiddleware,
  type NestModule,
  type OnModuleInit,
  RequestMethod,
} from '@nestjs/common';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { AuditService } from '../audit/audit.service.js';
import type { PlatformConfig } from '../config/config.loader.js';
import { PLATFORM_CONFIG } from '../config/config.module.js';
import { createAgentOwnershipWiring } from '../identity/identity.module.js';
import {
  createMountRuntime,
  MOUNT_RUNTIME,
  mountError,
  type MountHttpResult,
  type MountRuntime,
  type MountRuntimeDeps,
} from './mount.runtime.js';
import {
  FACADE_AGENT_QUERY,
  type FacadeAgentQuery,
} from '../facade/facade.controller.js';
import { InternalPresetController } from './internal-preset.controller.js';
import { InternalAgentController } from './internal-agent.controller.js';
import { matchMountRoute } from './route-table.js';

export { MOUNT_RUNTIME } from './mount.runtime.js';

/** body 上限：最大的一面是 org config 的 256KB，留一倍余量；超了直接 413，不读进来。 */
export const MOUNT_MAX_BODY_BYTES = 512 * 1024;

function normalizeHeaders(req: IncomingMessage): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    out[key] = Array.isArray(value) ? value.join(',') : value;
  }
  return out;
}

/** 读 body；超过上限返回 `null`（调用方回 413），不把超大 body 攒进内存。 */
async function readBody(req: IncomingMessage, limit: number): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer);
    size += buf.length;
    if (size > limit) return null;
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * 取请求体（B30-I17 真机修复）。
 *
 * Nest 在模块中间件之前就挂了 `express.json()`；对 `application/json` 请求，**原始流已被它消费完**，
 * 这里再 `for await (const chunk of req)` 读到的是空串——于是 `/v1/auth/token` 一律 400
 * "clientId 必填"（I17 首轮真机实测：`curl -H 'content-type: application/json'` 复现；
 * 改 `text/plain` 就正常，说明是 body 解析冲突而不是序列化问题）。
 *
 * 口径：**已经解析过就直接用解析结果**（重新序列化成字符串，控制器那边仍只认 `string`），
 * 没解析过（非 json content-type）才读流。不改 `main.ts` 的 bodyParser 装配（那是 I60 白名单），
 * 也不引入第二套解析器。
 *
 * 已知偏差（记账）：畸形 JSON / 超过 express 默认 100KB 时，body-parser 会先于本中间件回
 * 它自己的 4xx 信封，而不是 §1.3 信封；本层只兜「未解析」与「本层 512KB 上限」两条路。
 */
export async function readMountBody(req: IncomingMessage, limit: number): Promise<string | null> {
  const parsed = (req as IncomingMessage & { body?: unknown }).body;
  if (parsed !== undefined && parsed !== null && !Buffer.isBuffer(parsed)) {
    const text = typeof parsed === 'string' ? parsed : JSON.stringify(parsed);
    return Buffer.byteLength(text, 'utf8') > limit ? null : text;
  }
  return readBody(req, limit);
}

function writeResult(res: ServerResponse, result: MountHttpResult): void {
  res.statusCode = result.status;
  for (const [key, value] of Object.entries(result.headers)) res.setHeader(key, value);
  res.end(result.body);
}

/**
 * 挂载中间件。三条纪律：
 *   1. **先问路由表**：不归我管的请求连 body 都不读，直接 `next()`（读了会把下游的 body 吃掉）。
 *   2. 读不到/超长 → 413；运行时抛错 → 500 `INTERNAL`（不把内部异常原文吐给调用方）。
 *   3. 绝不 `next()` 之后再写响应（`handle()` 返回 null 才 `next()`）。
 */
@Injectable()
export class MountHttpMiddleware implements NestMiddleware {
  private readonly log = new Logger(MountHttpMiddleware.name);

  constructor(@Inject(MOUNT_RUNTIME) private readonly runtime: MountRuntime) {}

  async use(req: IncomingMessage, res: ServerResponse, next: (error?: unknown) => void): Promise<void> {
    const url = req.url === undefined || req.url === '' ? '/' : req.url;
    const method = (req.method ?? 'GET').toUpperCase();
    const path = url.split('?')[0] ?? '/';
    if (matchMountRoute(method, path) === null) {
      next();
      return;
    }

    let body: string | undefined;
    if (method !== 'GET' && method !== 'HEAD') {
      const read = await readMountBody(req, MOUNT_MAX_BODY_BYTES);
      if (read === null) {
        writeResult(res, mountError(413, 'PAYLOAD_TOO_LARGE', `body 超过 ${String(MOUNT_MAX_BODY_BYTES)} 字节`, { path }));
        return;
      }
      body = read;
    }

    let result: MountHttpResult | null;
    try {
      result = await this.runtime.handle({
        method,
        url,
        headers: normalizeHeaders(req),
        ...(body === undefined ? {} : { body }),
      });
    } catch (error) {
      // 挂载层自己出错（不该发生）：记一行，回 500 信封，不外泄堆栈。
      this.log.error(`挂载层异常 ${method} ${path}: ${error instanceof Error ? error.message : String(error)}`);
      writeResult(res, mountError(500, 'INTERNAL', '挂载层内部错误', { path }));
      return;
    }
    if (result === null) {
      next();
      return;
    }
    writeResult(res, result);
  }
}

/** 装配期一行日志：挂了哪几条、哪几面休眠。 */
@Injectable()
export class MountBootstrap implements OnModuleInit {
  private readonly log = new Logger(MountBootstrap.name);

  constructor(@Inject(MOUNT_RUNTIME) private readonly runtime: MountRuntime) {}

  onModuleInit(): void {
    const status = this.runtime.status();
    this.log.log(
      `挂载就绪：${status.routes.join(' ')}｜org=${status.org} identity=${status.identity}` +
        ` platformAuth=${status.platformAuth} agents=${status.agents} fourlib=${status.fourlib}` +
        ` agentOwnership=${status.agentOwnership}` +
        `（/mcp 与 /v1/ticker/fire 由 butler 中间件接）`,
    );
  }
}

/**
 * 装配 `MOUNT_RUNTIME` 的 deps（B36-I13）：**Nest 工厂只许调它，不许在工厂里再拼一遍**。
 *
 * 为什么要单独拎出来当纯函数：`MountRuntimeDeps` 的端口字段名（`agentOwnership`）与
 * `createAgentOwnershipWiring()` 的返回键名（`ownership`）**不一致**，而这里原先写的是
 * `...createAgentOwnershipWiring(config)`——对象展开绕过了 TS 的 excess property check，
 * 于是 deps 上多出的是 `ownership`，`createMountRuntime()` 读 `deps.agentOwnership` 永远拿到
 * `undefined`，`pool !== undefined`（有 PG）时**装配期必抛** `mount 装配失败：agent 面激活但缺归属
 * 登记端口` 起不来（真机 pod 内实测 deps keys = `['audit','agentAudit','ownership']`）。
 * 旧单测全是 `createMountRuntime(env, { agentOwnership: 桩 })` 直传，没人走这条生产线，所以 CI 没红。
 *
 * 纪律（B35 已记过的同类教训）：
 * 1. **逐个键显式赋值**，绝不展开别人的返回值 —— 展开导致的键名错位是类型系统查不出来的；
 * 2. 返回值必须过 `MountRuntimeDeps` 的类型检查，键名拼错在这里就会编译失败；
 * 3. 装配期 fail-closed 的抛错（缺连接串 / 缺部署组织）由 `createAgentOwnershipWiring()` 抛出，
 *    这里**不吞、不兜底**：那正是"半残比起不来更难查"的防线。
 *
 * 审计两个端口形状不同（`OrgMembersAuditPort` 是函数，`AgentAuditPort` 是 `{ record }` 对象），
 * 都绑 DI 里**既有**的同一个 `AuditService` 实例，绝不 `new`。
 */
export function buildMountRuntimeDeps(
  audit: AuditService,
  config: PlatformConfig,
): MountRuntimeDeps {
  return {
    audit: (input) => audit.record(input),
    agentAudit: { record: (event) => audit.record(event) },
    // 显式取键（**不要**写成 `...createAgentOwnershipWiring(config)`）：端口叫 `agentOwnership`。
    agentOwnership: createAgentOwnershipWiring(config).ownership,
  };
}

@Module({
  // I21：内部读预设口（`GET /internal/presets/:presetId`）走 Nest 路由，与 `internal/sessions` 同款；
  // 仓储取 MOUNT_RUNTIME 装配的那份 org 仓储，不自建池。
  // I37a：内部读 agent 口（`GET /internal/agents/:agentId`）同款挂载；仓储复用 MOUNT_RUNTIME
  // 那份 identity 仓储（与 I24 facade 端口同一份 `agentRepository.getAgent()`），不自建池。
  controllers: [InternalPresetController, InternalAgentController],
  providers: [
    {
      provide: MOUNT_RUNTIME,
      // B35-I14 · 成员审计端口注入 DI 里**既有**的 `AuditService`（`AuditModule` 是 @Global 且 exports 了它，
      // 故不需要 `imports: [AuditModule]`）。严禁在这里 `new AuditService(...)`：那等于伪造审计，
      // 且内存模式的 AuditService 不能用于生产。
      // `OrgMembersAuditPort` 是函数签名（members.service.ts:211），这里把既有实例的 `record` 绑上去；
      // 直接传实例会在 `this.audit(event)` 处抛 TypeError 并被 writeAudit 的 try/catch 静默吞掉。
      // B36-I02 · 四库面同理在 `createMountRuntime()` 内部自建（缺省 `FourLibService(new PgFourLibProvider(pool))`），
      // 本壳不注入服务实例、也不自建池。
      // B36-I11 · agent 归属端口 / agent 审计端口在这里**真的接上**（I03 只在控制器上开了口子）：
      //   · 归属：`createAgentOwnershipWiring(config)` 按 `config.fourlib.pg` 选 PG 注册表（按目标组织取，
      //     与 `GatewayModule` 同一开关 + 同一组织来源），缺连接串 / 缺部署组织即装配期抛错；
      //   · 审计：`AgentAuditPort` 是 `{ record(event) }` **对象**形状（与成员面的函数端口不同），
      //     绑同一个既有 `AuditService` 实例，绝不 `new`。
      // B36-I13 · deps 的组装整段挪进纯函数 `buildMountRuntimeDeps()`（同文件导出、有单测），
      // 本工厂**只负责调它**：键名不一致（`ownership` vs `agentOwnership`）这类 TS 查不出的装配错，
      // 必须被单测而不是被发布挡住。
      inject: [AuditService, PLATFORM_CONFIG],
      useFactory: (audit: AuditService, config: PlatformConfig): MountRuntime =>
        createMountRuntime(process.env, buildMountRuntimeDeps(audit, config)),
    },
    // B30-I24：门面 agentId → presetId 解析端口，复用 MOUNT_RUNTIME 那份 identity 仓储；
    // 休眠（无 PG）时提供 `undefined`，门面按无预设降级。
    {
      provide: FACADE_AGENT_QUERY,
      useFactory: (runtime: MountRuntime): FacadeAgentQuery | undefined => {
        const repository = runtime.agentRepository;
        if (repository === undefined) return undefined;
        return {
          getAgentPreset: async (agentId: string) => {
            const agent = await repository.getAgent(agentId);
            return agent === null ? null : { presetId: agent.presetId };
          },
        };
      },
      inject: [MOUNT_RUNTIME],
    },
    MountHttpMiddleware,
    MountBootstrap,
  ],
  exports: [MOUNT_RUNTIME, FACADE_AGENT_QUERY],
})
export class MountModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(MountHttpMiddleware).forRoutes({ path: '*', method: RequestMethod.ALL });
  }
}
