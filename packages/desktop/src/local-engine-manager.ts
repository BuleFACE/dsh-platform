import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, openSync, closeSync } from 'node:fs';
import path from 'node:path';
import type { LocalEngineConfig } from './config.js';
import type { ShellLogger } from './logger.js';
import { probeHealthz } from './health.js';
import { matchesIdentity } from './core-manager.js';
import {
  buildBridgeEnv,
  buildPlatformEnv,
  readEngineCredentials,
  resolveLocalEngine,
  type ResolvedLocalEngine,
} from './local-engine-env.js';

/**
 * 本地形态引擎栈自管托管（engine-bridge + platform-core 一条进程树）。
 *
 * 收口纪律（与 CoreProcessManager 同口径，并扩展到双进程）：
 * - 只记录本壳自己拉起、并记录了 PID 的子进程；退出/停止时只收这些；
 * - 绝不按端口/进程名全局枚举去杀别人已在跑的实例（8101/3111/3081/3100/27017/3199 等共享实例不受影响）；
 * - 停止前做 PID 身份校验（进程名 + 命令行入口匹配），身份不符或查询失败则拒绝终止（fail-safe，宁可不杀不误杀）；
 * - 进程树回收走 taskkill /T /F（Windows），覆盖桥拉起的 dsh 孙进程；凭据只注入子进程环境，本模块不记录值。
 *
 * 拉起方式选型：本模块采用「壳内直拉」而非调用 scripts/local-engine 启动器——
 * 那套脚本把 8101/3111 写死且为并行任务的实测证据（只读不可改），壳侧需要可参数化端口，
 * 且直拉使桥/门面进程直接挂在壳进程树下，便于按 PID 树干净回收。env 契约对齐 start.ps1，
 * 集中在 local-engine-env.ts 一处组装，不在此散落硬编码。
 */

export type LocalRole = 'bridge' | 'platform';

export interface LocalOwnedChild {
  role: LocalRole;
  pid: number;
  entry: string;
  host: string;
  port: number;
  outLog: string;
  errLog: string;
  stopped: boolean;
}

export interface LocalSpawnOutcome {
  spawned: boolean;
  bridgePid?: number;
  platformPid?: number;
  reason: string;
}

interface OwnedRecord {
  child: ChildProcess | null;
  info: LocalOwnedChild;
  outFd: number;
  errFd: number;
}

const HEALTHZ_PATH = '/healthz';
const SLEEP_MS = 500;

export class LocalEngineManager {
  private readonly owned = new Map<number, OwnedRecord>();

  constructor() {
    // 进程退出事件兜底：正常 before-quit/崩溃链路已走异步 stopOwned；
    // 此处仅作同步尽力回收（exit 事件里无法再跑异步 taskkill）。被任务管理器强杀（TerminateProcess）
    // 时 OS 不保证执行任何处理器，该残余风险由托管表内 PID 与 .tmp 日志留档，下次启动不按端口全局清场。
    process.on('exit', () => {
      for (const record of this.owned.values()) {
        try {
          record.child?.kill();
        } catch {
          // 退出阶段忽略回收异常
        }
      }
    });
  }

  get ownedPids(): number[] {
    return [...this.owned.keys()].filter((pid) => pid > 0);
  }

  listOwned(): LocalOwnedChild[] {
    return [...this.owned.values()].map((x) => x.info);
  }

  /**
   * 必要时拉起本壳自管的 bridge + platform-core。
   * @param cfg 本地引擎配置段
   * @param repoRoot 仓库根（coreSpawn.repoRoot）
   * @param fallbackNodePath coreSpawn.nodePath（本地段未配置 Node 路径时回退）
   * @param platformReachable 启动前探测：platform-core 端口是否已可达（可达即判定外部实例，整栈跳过、不重复拉起）
   * @param logger 壳日志
   */
  async ensureStarted(
    cfg: LocalEngineConfig,
    repoRoot: string,
    fallbackNodePath: string,
    platformReachable: boolean,
    readyTimeoutMs: number,
    logger: ShellLogger,
  ): Promise<LocalSpawnOutcome> {
    if (platformReachable) {
      return {
        spawned: false,
        reason: 'platform-core 端口已在监听，判定为外部实例，整栈跳过拉起（本壳不会停止它）',
      };
    }

    const resolved = resolveLocalEngine(cfg, repoRoot, fallbackNodePath);

    const prereq = this.checkPrerequisites(resolved);
    if (prereq) {
      return { spawned: false, reason: prereq };
    }

    const cred = readEngineCredentials(repoRoot);
    if (!cred.doubaoApiKey) {
      return {
        spawned: false,
        reason: '缺少 config/engine.local.env 的 DOUBAO_API_KEY，bridge 无法调用模型提供方，本壳不拉本地栈',
      };
    }

    // 桥端口已被外部占用（而门面未起）：fail-safe 不重复拉起，避免双桥抢同一 dsh 入口。
    const bridgeUrl = `http://${resolved.host}:${resolved.bridgePort}`;
    const bridgeProbe = await probeHealthz(bridgeUrl, HEALTHZ_PATH, 2000);
    if (bridgeProbe.reachable) {
      logger.warn('local_engine_bridge_external', { port: resolved.bridgePort });
      return { spawned: false, reason: `bridge 端口 ${resolved.bridgePort} 已被外部实例占用，跳过拉起` };
    }

    mkdirSync(resolved.logDirAbs, { recursive: true });
    mkdirSync(resolved.workspaceAbs, { recursive: true });
    mkdirSync(resolved.archiveAbs, { recursive: true });
    mkdirSync(resolved.dshHomeAbs, { recursive: true });
    mkdirSync(resolved.runtimeTmpAbs, { recursive: true });

    // 1) engine-bridge
    const bridgeRecord = this.spawnChild('bridge', resolved, buildBridgeEnv(resolved, cred), logger);
    if (!bridgeRecord) {
      return { spawned: false, reason: 'bridge 直拉子进程失败（见本地引擎日志目录）' };
    }
    const bridgeReady = await this.waitHealthz(bridgeUrl, readyTimeoutMs);
    if (!bridgeReady) {
      await this.stopRecord(bridgeRecord, logger);
      return { spawned: false, reason: `bridge 在超时内未就绪（端口 ${resolved.bridgePort}），已回收本壳拉起的桥进程` };
    }

    // 2) platform-core
    const platformUrl = `http://${resolved.host}:${resolved.platformPort}`;
    const platformRecord = this.spawnChild('platform', resolved, buildPlatformEnv(resolved, cred), logger);
    if (!platformRecord) {
      await this.stopRecord(bridgeRecord, logger);
      return { spawned: false, reason: 'platform-core 直拉子进程失败，已回收本壳拉起的桥进程' };
    }
    const platformReady = await this.waitHealthz(platformUrl, readyTimeoutMs);
    if (!platformReady) {
      await this.stopRecord(platformRecord, logger);
      await this.stopRecord(bridgeRecord, logger);
      return { spawned: false, reason: `platform-core 在超时内未就绪（端口 ${resolved.platformPort}），已回收本壳拉起的桥与门面进程` };
    }

    logger.info('local_engine_owned_spawned', {
      bridgePid: bridgeRecord.info.pid,
      platformPid: platformRecord.info.pid,
      bridgePort: resolved.bridgePort,
      platformPort: resolved.platformPort,
    });
    return {
      spawned: true,
      bridgePid: bridgeRecord.info.pid,
      platformPid: platformRecord.info.pid,
      reason: `已拉起本地栈：bridge PID=${bridgeRecord.info.pid}（:${resolved.bridgePort}），platform-core PID=${platformRecord.info.pid}（:${resolved.platformPort}）`,
    };
  }

  /** 前置存在性校验；全部满足返回空串，否则返回中文失败原因。 */
  private checkPrerequisites(resolved: ResolvedLocalEngine): string {
    const missing: string[] = [];
    if (resolved.nodeExe !== 'node' && !existsSync(resolved.nodeExe)) missing.push(`node: ${resolved.nodeExe}`);
    if (!existsSync(resolved.bridgeEntryAbs)) missing.push(`bridge 入口: ${resolved.bridgeEntryAbs}`);
    if (!existsSync(resolved.platformEntryAbs)) missing.push(`platform 入口: ${resolved.platformEntryAbs}`);
    if (!existsSync(resolved.binJsAbs)) missing.push(`dsh bin.js: ${resolved.binJsAbs}`);
    if (!existsSync(resolved.patchYmlAbs)) missing.push(`patch.yml: ${resolved.patchYmlAbs}`);
    return missing.length > 0 ? `本地引擎前置缺失：${missing.join('、')}` : '';
  }

  private spawnChild(
    role: LocalRole,
    resolved: ResolvedLocalEngine,
    childEnv: NodeJS.ProcessEnv,
    logger: ShellLogger,
  ): OwnedRecord | null {
    const entryAbs = role === 'bridge' ? resolved.bridgeEntryAbs : resolved.platformEntryAbs;
    const port = role === 'bridge' ? resolved.bridgePort : resolved.platformPort;
    const stamp = `local-${role}-${resolved.host}-${port}-${Date.now()}`;
    const outLog = path.join(resolved.logDirAbs, `${stamp}.out.log`);
    const errLog = path.join(resolved.logDirAbs, `${stamp}.err.log`);
    let outFd: number;
    let errFd: number;
    try {
      outFd = openSync(outLog, 'a');
      errFd = openSync(errLog, 'a');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error('local_engine_log_open_failed', { role, error: message });
      return null;
    }

    let child: ChildProcess;
    try {
      child = spawn(resolved.nodeExe, [entryAbs], {
        cwd: resolved.repoRoot,
        env: childEnv,
        stdio: ['ignore', outFd, errFd],
        windowsHide: true,
        detached: false,
      });
    } catch (err) {
      closeSync(outFd);
      closeSync(errFd);
      const message = err instanceof Error ? err.message : String(err);
      logger.error('local_engine_spawn_failed', { role, error: message });
      return null;
    }

    const pid = child.pid ?? -1;
    const record: OwnedRecord = {
      child,
      info: { role, pid, entry: entryAbs, host: resolved.host, port, outLog, errLog, stopped: false },
      outFd,
      errFd,
    };
    this.registerOwned(record);
    logger.info('local_engine_child_spawned', { role, pid, port, entry: entryAbs });
    return record;
  }

  private registerOwned(record: OwnedRecord): void {
    const { child, info, outFd, errFd } = record;
    this.owned.set(info.pid, record);
    const cleanup = (): void => {
      this.owned.delete(info.pid);
      closeSync(outFd);
      closeSync(errFd);
    };
    child?.on('exit', cleanup);
    child?.on('error', cleanup);
  }

  private async waitHealthz(url: string, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + Math.max(timeoutMs, 1_000);
    while (Date.now() < deadline) {
      const result = await probeHealthz(url, HEALTHZ_PATH, 2_000);
      if (result.reachable) return true;
      await new Promise((resolve) => setTimeout(resolve, SLEEP_MS));
    }
    return false;
  }

  /** 查询进程身份（Windows CIM）；进程不存在或查询失败返回 null（fail-safe）。 */
  private async queryIdentity(pid: number): Promise<{ name: string; commandLine: string } | null> {
    if (process.platform !== 'win32') {
      return { name: 'node', commandLine: '' };
    }
    // 绝对路径调用 PowerShell：Electron/子进程 PATH 可能不含 System32，裸名 spawn 会 ENOENT。
    const psExe = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return new Promise((resolve) => {
      let probe: ChildProcess;
      try {
        probe = spawn(
          psExe,
          [
            '-NoProfile',
            '-Command',
            `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; if ($p) { "$($p.Name)|$($p.CommandLine)" }`,
          ],
          { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true },
        );
      } catch {
        resolve(null);
        return;
      }
      let buf = '';
      probe.stdout?.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
      });
      probe.on('exit', () => {
        const line = buf.trim();
        if (!line) {
          resolve(null);
          return;
        }
        const sep = line.indexOf('|');
        const name = sep >= 0 ? line.slice(0, sep) : line;
        const commandLine = sep >= 0 ? line.slice(sep + 1) : '';
        resolve({ name, commandLine });
      });
      probe.on('error', () => resolve(null));
    });
  }

  /**
   * 停止本壳自己拉起的 bridge/platform-core 进程树；外部已在跑的进程不在表内，不受影响。
   * 先收门面再收桥；停止前校验 PID 身份，身份不符或查询失败则拒绝终止并记录告警。
   */
  async stopOwned(logger: ShellLogger): Promise<void> {
    const records = [...this.owned.values()].reverse();
    for (const record of records) {
      await this.stopRecord(record, logger);
    }
  }

  private async stopRecord(record: OwnedRecord, logger: ShellLogger): Promise<void> {
    const { child, info } = record;
    if (info.stopped) return;
    info.stopped = true;

    const identity = await this.queryIdentity(info.pid);
    if (identity && matchesIdentity(identity.name, identity.commandLine, info.entry)) {
      this.killTree(info.pid, logger);
      logger.info('local_engine_stopped_owned', { role: info.role, pid: info.pid, port: info.port });
    } else {
      logger.warn('local_engine_stop_identity_mismatch', {
        role: info.role,
        pid: info.pid,
        reason: identity === null ? '进程不存在或身份查询失败' : '命令行入口不匹配，拒绝终止',
      });
    }

    if (child && !child.killed) {
      child.kill();
    }
  }

  /** 按进程树终止（Windows taskkill /T /F 覆盖孙进程；非 Windows 退化为单进程 kill）。 */
  private killTree(pid: number, logger: ShellLogger): void {
    if (process.platform !== 'win32') {
      try {
        process.kill(pid);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logger.error('local_engine_kill_failed', { pid, error: message });
      }
      return;
    }
    const taskkill = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
    try {
      spawn(taskkill, ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error('local_engine_taskkill_failed', { pid, error: message });
      try {
        process.kill(pid);
      } catch {
        // 兜底单进程终止失败也不阻断回收流程
      }
    }
  }
}
