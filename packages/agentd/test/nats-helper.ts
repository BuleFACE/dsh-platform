/**
 * B33-I06 · 测试辅助：拉起本地内存 nats-server（不连测试机、不建现场流）。
 *
 * 二进制解析顺序：env `NATS_SERVER_BIN` → `~/.local/bin/nats-server`。
 * 起不来时本模块导出 `hasLocalNatsServer=false`，测试用 `describe.skip` 标注并注明
 * （台账允许退临时流，仍算 B 档）。
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:net';
import { spawn, type ChildProcess } from 'node:child_process';

function resolveBinary(): string | null {
  const candidates = [process.env.NATS_SERVER_BIN, join(process.env.HOME ?? '/home/user', '.local/bin/nats-server')];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return null;
}

export const LOCAL_NATS_BIN = resolveBinary();
export const hasLocalNatsServer = LOCAL_NATS_BIN !== null;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server: Server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => {
        if (address && typeof address === 'object') resolve(address.port);
        else reject(new Error('无法分配本地端口'));
      });
    });
    server.on('error', reject);
  });
}

function waitTcpReady(port: number, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = (): void => {
      const sock = createServer();
      sock.once('error', () => {
        sock.close();
        if (Date.now() > deadline) reject(new Error(`本地 nats-server ${port} 就绪超时`));
        else setTimeout(attempt, 50);
      });
      sock.once('listening', () => {
        sock.close(() => resolve());
      });
      sock.listen(port, '127.0.0.1');
    };
    attempt();
  });
}

export interface LocalNatsServer {
  port: number;
  url: string;
  stop(): Promise<void>;
}

/** 拉起一个本地 nats-server（JetStream 开，存储目录临时），返回连接信息。 */
export async function startLocalNatsServer(): Promise<LocalNatsServer> {
  if (LOCAL_NATS_BIN === null) throw new Error('本地 nats-server 二进制不可用（设 NATS_SERVER_BIN 或装到 ~/.local/bin）');
  const port = await freePort();
  const storeDir = mkdtempSync(join(tmpdir(), 'agentd-nats-'));
  const child: ChildProcess = spawn(
    LOCAL_NATS_BIN,
    ['--port', String(port), '--jetstream', '--store_dir', storeDir, '--http_port', '-1'],
    { stdio: 'ignore' },
  );
  await waitTcpReady(port);
  return {
    port,
    url: `nats://127.0.0.1:${port}`,
    stop: () =>
      new Promise((resolve) => {
        child.once('exit', () => {
          rmSync(storeDir, { recursive: true, force: true });
          resolve();
        });
        child.kill('SIGTERM');
        setTimeout(() => child.kill('SIGKILL'), 2_000).unref();
      }),
  };
}
