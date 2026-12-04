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

import { createMountRuntime, mountError, type MountHttpResult, type MountRuntime } from './mount.runtime.js';
import { matchMountRoute } from './route-table.js';

export const MOUNT_RUNTIME = 'MOUNT_RUNTIME';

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
      const read = await readBody(req, MOUNT_MAX_BODY_BYTES);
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
        ` platformAuth=${status.platformAuth} agents=${status.agents}（/mcp 与 /v1/ticker/fire 由 butler 中间件接）`,
    );
  }
}

@Module({
  providers: [
    { provide: MOUNT_RUNTIME, useFactory: (): MountRuntime => createMountRuntime() },
    MountHttpMiddleware,
    MountBootstrap,
  ],
  exports: [MOUNT_RUNTIME],
})
export class MountModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(MountHttpMiddleware).forRoutes({ path: '*', method: RequestMethod.ALL });
  }
}
