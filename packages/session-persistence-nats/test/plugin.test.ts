/**
 * B32-I08b-2a · 插件入口挂载测试。
 *
 * 判据：模块导出 `name` / `apply`；干净 `Context` 里 `ctx.plugin(module)` 挂载
 * 不抛（原 `invalid plugin, expect function or object with an "apply" method`
 * 复测转 OK），`sessionPersistence` 服务注册为 `NatsSessionPersistence`。
 * 传输连接惰性建立，挂载阶段不连真 NATS。
 */
import { describe, expect, it } from 'vitest';
import { Context } from '@deepseek-ai/cordis';
import { NatsSessionPersistence } from '../src/persistence.js';
import * as plugin from '../src/index.js';

describe('B32-I08b-2a 插件挂载', () => {
  it('模块导出 name 标签与 apply 函数', () => {
    expect(plugin.name).toBe('session-persistence-nats');
    expect(typeof plugin.apply).toBe('function');
  });

  it('干净 Context 挂载模块不抛，sessionPersistence 服务注册为 NatsSessionPersistence', async () => {
    const ctx = new Context();

    const fiber = ctx.plugin(plugin, {});
    await fiber.await();

    expect(ctx.sessionPersistence).toBeInstanceOf(NatsSessionPersistence);
    await fiber.dispose();
  });
});
