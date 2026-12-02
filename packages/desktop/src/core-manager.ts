import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, openSync, closeSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { CoreSpawnConfig } from './config.js';
import type { ShellLogger } from './logger.js';

/**
 * 壳自拉子进程托管。
 *
 * 收口纪律：
 * - 只记录本壳自己拉起、并记录了 PID 的子进程，退出/停止时只收这些；
 * - 绝不按端口/进程名枚举去杀别人已在跑的实例（3080/3100/27017 等共享实例不受影响）；
 * - 停止前做 PID 身份校验（进程名 + 命令行入口匹配），避免 PID 复用误杀；
 * - 凭据由外部启动器脚本自行注入，本模块不读取、不复制凭据逻辑。
 */

export type SpawnMode = 'launcher' | 'direct';

export interface OwnedChild {
  /** 业务子进程 PID（脚本模式来自 stdout 的 NEW_PID；直拉模式为子进程 PID） */
  pid: number;
  /** 启动器外壳进程 PID（直拉模式为 null） */
  launcherPid: number | null;
  mode: SpawnMode;
  entry: string;
  host: string;
  port: number;
  outLog: string;
  errLog: string;
  stopped: boolean;
}

export interface SpawnOutcome {
  spawned: boolean;
  pid?: number;
  launcherPid?: number;
  mode?: SpawnMode;
  reason: string;
}

const NEW_PID_RE = /NEW_PID=\s*(\d+)/;
/** 等待启动器脚本输出 NEW_PID 的上限（毫秒） */
const LAUNCHER_AWAIT_MS = 10_000;

/** 从一行 stdout 解析 NEW_PID=<pid>；解析不到返回 null（纯函数，可单测）。 */
export function parseNewPid(line: string): number | null {
  const match = NEW_PID_RE.exec(line);
  if (!match || !match[1]) return null;
  const pid = Number(match[1]);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

/**
 * PID 身份匹配（纯函数，可单测）：进程名需为 node/外壳解释器，命令行需含预期入口标记。
 * 任一侧缺失时按不匹配处理（fail-safe，宁可不杀也不误杀）。
 */
export function matchesIdentity(procName: string, commandLine: string, expectedEntry: string): boolean {
  const name = procName.trim().toLowerCase();
  const nameOk = /^(node|node\.exe)$/.test(name);
  if (!nameOk) return false;
  const entry = expectedEntry.trim().toLowerCase();
  if (!entry) return false;
  const cmd = commandLine.toLowerCase().replace(/\\/g, '/');
  const marker = entry.replace(/\\/g, '/');
  const basename = path.posix.basename(marker);
  return cmd.includes(marker) || (basename !== '' && cmd.includes(basename));
}

interface OwnedRecord {
  child: ChildProcess | null;
  info: OwnedChild;
  outFd: number;
  errFd: number;
}

export class CoreProcessManager {
  private readonly owned = new Map<number, OwnedRecord>();

  get ownedPids(): number[] {
    return [...this.owned.keys()].filter((pid) => pid > 0);
  }

  listOwned(): OwnedChild[] {
    return [...this.owned.values()].map((x) => x.info);
  }

  /**
   * 必要时拉起壳自己的 platform-core 子进程。
   * @param cfg 壳配置
   * @param alreadyReachable 启动前探测：目标 coreUrl 是否已可达（可达则判定外部实例，绝不重复拉起）
   */
  async ensureStarted(
    cfg: CoreSpawnConfig,
    alreadyReachable: boolean,
    logger: ShellLogger,
  ): Promise<SpawnOutcome> {
    if (alreadyReachable) {
      return {
        spawned: false,
        reason: '目标服务已在监听，判定为外部实例，跳过拉起（本壳不会停止它）',
      };
    }

    const launcherAbs = this.resolveLauncher(cfg);
    if (launcherAbs) {
      if (existsSync(launcherAbs)) {
        return this.spawnLauncher(cfg, launcherAbs);
      }
      logger.warn('launcher_missing', { launcher: launcherAbs });
    }

    return this.spawnDirect(cfg, logger);
  }

  private resolveLauncher(cfg: CoreSpawnConfig): string | null {
    const raw = cfg.launcherCmd.trim();
    if (!raw) return null;
    return path.isAbsolute(raw) ? raw : path.join(cfg.repoRoot, raw);
  }

  private prepareLogFiles(cfg: CoreSpawnConfig, stamp: string): { outLog: string; errLog: string } {
    const logDir = path.isAbsolute(cfg.logDir) ? cfg.logDir : path.join(cfg.repoRoot, cfg.logDir);
    mkdirSync(logDir, { recursive: true });
    return {
      outLog: path.join(logDir, `${stamp}.out.log`),
      errLog: path.join(logDir, `${stamp}.err.log`),
    };
  }

  private spawnLauncher(
    cfg: CoreSpawnConfig,
    launcherAbs: string,
  ): Promise<SpawnOutcome> {
    const stamp = `launcher-${cfg.host}-${cfg.port}-${Date.now()}`;
    const { outLog, errLog } = this.prepareLogFiles(cfg, stamp);
    const outFd = openSync(outLog, 'a');
    const errFd = openSync(errLog, 'a');

    const isPs1 = launcherAbs.toLowerCase().endsWith('.ps1');
    const command = isPs1 ? 'powershell.exe' : launcherAbs;
    const args = isPs1 ? ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', launcherAbs] : [];

    return new Promise((resolve) => {
      let child: ChildProcess;
      try {
        child = spawn(command, args, {
          cwd: cfg.repoRoot,
          env: { ...process.env },
          stdio: ['ignore', 'pipe', errFd],
          windowsHide: true,
          detached: false,
        });
      } catch (err) {
        closeSync(outFd);
        closeSync(errFd);
        const message = err instanceof Error ? err.message : String(err);
        resolve({ spawned: false, reason: `拉起启动器失败：${message}` });
        return;
      }

      const launcherPid = child.pid ?? -1;
      let businessPid: number | null = null;
      let settled = false;

      const finish = (outcome: SpawnOutcome): void => {
        if (settled) return;
        settled = true;
        resolve(outcome);
      };

      child.stdout?.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        try {
          writeFileSync(outFd, text, { flag: 'a' });
        } catch {
          // 日志写入失败不影响托管判定
        }
        for (const line of text.split(/\r?\n/)) {
          const pid = parseNewPid(line);
          if (pid !== null) businessPid = pid;
        }
      });

      const timer = setTimeout(() => {
        if (businessPid !== null) {
          this.registerOwned({
            pid: businessPid,
            launcherPid,
            mode: 'launcher',
            entry: cfg.entry,
            host: cfg.host,
            port: cfg.port,
            outLog,
            errLog,
            outFd,
            errFd,
            child,
          });
          finish({
            spawned: true,
            pid: businessPid,
            launcherPid,
            mode: 'launcher',
            reason: `已通过启动器拉起自管子进程 PID=${businessPid}（端口 ${cfg.port}）`,
          });
        } else {
          closeSync(outFd);
          closeSync(errFd);
          finish({
            spawned: false,
            reason: '启动器脚本未输出 NEW_PID=<pid>，本壳无法安全托管，未记录自管 PID',
          });
        }
      }, LAUNCHER_AWAIT_MS);

      child.on('exit', () => {
        clearTimeout(timer);
        if (businessPid !== null) {
          this.registerOwned({
            pid: businessPid,
            launcherPid,
            mode: 'launcher',
            entry: cfg.entry,
            host: cfg.host,
            port: cfg.port,
            outLog,
            errLog,
            outFd,
            errFd,
            child,
          });
          finish({
            spawned: true,
            pid: businessPid,
            launcherPid,
            mode: 'launcher',
            reason: `已通过启动器拉起自管子进程 PID=${businessPid}（端口 ${cfg.port}）`,
          });
        } else {
          closeSync(outFd);
          closeSync(errFd);
          finish({ spawned: false, reason: '启动器进程已退出，但未解析到 NEW_PID=<pid>' });
        }
      });

      child.on('error', (err) => {
        clearTimeout(timer);
        closeSync(outFd);
        closeSync(errFd);
        finish({ spawned: false, reason: `启动器进程异常：${err.message}` });
      });
    });
  }

  private spawnDirect(cfg: CoreSpawnConfig, logger: ShellLogger): SpawnOutcome {
    if (cfg.entry.trim() === '') {
      return {
        spawned: false,
        reason: '未配置直拉入口（打包态默认不含引擎本体），本壳不拉起本地服务',
      };
    }
    const entryAbs = path.isAbsolute(cfg.entry) ? cfg.entry : path.join(cfg.repoRoot, cfg.entry);
    if (!existsSync(entryAbs)) {
      return {
        spawned: false,
        reason: `该环境未配置可用启动命令：启动器脚本缺失，回退入口也不存在：${entryAbs}`,
      };
    }

    const stamp = `direct-${cfg.host}-${cfg.port}-${Date.now()}`;
    const { outLog, errLog } = this.prepareLogFiles(cfg, stamp);
    const outFd = openSync(outLog, 'a');
    const errFd = openSync(errLog, 'a');

    // 基础环境注入：local 基线 + 自管端口；不含任何凭据（凭据由启动器链路负责）
    const childEnv: NodeJS.ProcessEnv = { ...process.env };
    childEnv.DSH_ENV = childEnv.DSH_ENV ?? 'local';
    childEnv.DSH__SERVER__HOST = cfg.host;
    childEnv.DSH__SERVER__PORT = String(cfg.port);

    const nodeBin = cfg.nodePath.trim() === '' ? 'node' : cfg.nodePath;
    let child: ChildProcess;
    try {
      child = spawn(nodeBin, [entryAbs], {
        cwd: cfg.repoRoot,
        env: childEnv,
        stdio: ['ignore', outFd, errFd],
        windowsHide: true,
        detached: false,
      });
    } catch (err) {
      closeSync(outFd);
      closeSync(errFd);
      const message = err instanceof Error ? err.message : String(err);
      return { spawned: false, reason: `直拉子进程失败：${message}` };
    }

    const pid = child.pid ?? -1;
    this.registerOwned({
      pid,
      launcherPid: null,
      mode: 'direct',
      entry: entryAbs,
      host: cfg.host,
      port: cfg.port,
      outLog,
      errLog,
      outFd,
      errFd,
      child,
    });

    logger.info('core_spawned_direct', { pid, port: cfg.port, entry: cfg.entry });
    return {
      spawned: true,
      pid,
      mode: 'direct',
      reason: `已直拉自管子进程 PID=${pid}（端口 ${cfg.port}）`,
    };
  }

  private registerOwned(args: {
    pid: number;
    launcherPid: number | null;
    mode: SpawnMode;
    entry: string;
    host: string;
    port: number;
    outLog: string;
    errLog: string;
    outFd: number;
    errFd: number;
    child: ChildProcess | null;
  }): void {
    const info: OwnedChild = {
      pid: args.pid,
      launcherPid: args.launcherPid,
      mode: args.mode,
      entry: args.entry,
      host: args.host,
      port: args.port,
      outLog: args.outLog,
      errLog: args.errLog,
      stopped: false,
    };
    this.owned.set(args.pid, { child: args.child, info, outFd: args.outFd, errFd: args.errFd });
    const cleanup = (): void => {
      this.owned.delete(args.pid);
      closeSync(args.outFd);
      closeSync(args.errFd);
    };
    args.child?.on('exit', cleanup);
    args.child?.on('error', cleanup);
  }

  /** 查询进程身份（Windows CIM）；进程不存在或查询失败返回 null（fail-safe）。 */
  private async queryIdentity(pid: number): Promise<{ name: string; commandLine: string } | null> {
    if (process.platform !== 'win32') {
      // 非 Windows 仅做存在性判断；身份匹配退化为不拦截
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
   * 停止本壳自己拉起的子进程；外部已在跑的进程不在表内，不受影响。
   * 停止前校验 PID 身份；身份不符或查询失败则拒绝终止并记录告警。
   */
  async stopOwned(logger: ShellLogger): Promise<void> {
    for (const record of [...this.owned.values()]) {
      const { child, info } = record;
      if (info.stopped) continue;
      info.stopped = true;

      if (child && !child.killed && info.mode === 'direct') {
        child.kill();
        logger.info('core_stopped_owned', { pid: info.pid, mode: info.mode });
        continue;
      }

      // 脚本模式业务进程不持有 ChildProcess 句柄：先做身份校验再终止
      const identity = await this.queryIdentity(info.pid);
      if (identity && matchesIdentity(identity.name, identity.commandLine, info.entry)) {
        try {
          process.kill(info.pid);
          logger.info('core_stopped_owned', { pid: info.pid, mode: info.mode });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          logger.error('core_stop_failed', { pid: info.pid, error: message });
        }
      } else {
        logger.warn('core_stop_identity_mismatch', {
          pid: info.pid,
          reason: identity === null ? '进程不存在或身份查询失败' : '命令行入口不匹配，拒绝终止',
        });
      }

      if (child && !child.killed) {
        child.kill();
      }
    }
  }
}
