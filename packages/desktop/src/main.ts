import { app, BrowserWindow, ipcMain, Menu, dialog } from 'electron';
import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ShellConfig } from './config.js';
import type { HealthzResult } from './health.js';
import type { CoreSource, ShellStatus } from './shared.js';

/**
 * DSH 桌面壳（P0 可演示版）。
 * 定位：门户的轻外壳 + 本地引擎管理入口；不自研会话 UI（会话层由 LibreChat 二开承担）。
 * 收口纪律：只启停本壳自己拉起的子进程；外部共享实例（3080/3100/27017 等）只读探测，不杀不停。
 *
 * 崩溃弹窗收口：模块加载/引导阶段的任何异常都走受控兜底——先写日志文件，再按模式决定提示方式：
 *   · 正常模式：弹**一次**中文受控提示（dialog.showErrorBox，带日志路径），同一进程绝不重复弹；
 *   · 自检模式（--smoke）：零弹窗、只写日志、静默退出，验证过程不得打扰用户屏幕。
 * 无论哪种模式，都不再触发 Electron 默认英文 “A javascript error occurred in the main process” 对话框。
 *
 * 加载顺序收口：本入口只静态依赖 Electron/Node 内置模块；内部业务模块全部惰性 require，
 * 必须先通过 dist 产物齐全性校验，再加载内部模块。残缺产物在 require 阶段被拦截并写日志退出，
 * 不会带着残缺依赖进 Electron 主进程初始化。
 */

/**
 * 打包态标识（来自 app.isPackaged）。开发态恒为 false；差异只走“是否打包 + 配置”，
 * 不设环境分支开关，不硬编码任何开发机绝对路径。
 */
const PACKAGED = app.isPackaged;
/**
 * 应用目录：打包态取 asar 内根目录（app.getAppPath()），不再从仓库上溯得 repoRoot；
 * 开发态保持现状：__dirname 上一级（packages/desktop）。
 */
const PACKAGE_DIR = PACKAGED ? app.getAppPath() : path.resolve(__dirname, '..');
const PROBE_TIMEOUT_MS = 3000;

/** 用户目录解析（打包态日志/状态落这里）；getPath 异常时退到系统临时目录，不阻断致命兜底。 */
function resolveUserDataDir(): string {
  try {
    return app.getPath('userData');
  } catch {
    return path.join(os.tmpdir(), 'DSH');
  }
}

/**
 * 管道断开防护（必须在任何日志写入之前生效）：
 * 宿主终端/父进程关闭 stdout、stderr 管道时，控制台写入会产生 EPIPE；
 * 若不在此处吞掉流上的 error，EPIPE 会升级成 uncaughtException，
 * 与下面的致命兜底互相递归（历史事故：日志被刷到 200MB+ 且进程不退出）。
 */
for (const stream of [process.stdout, process.stderr]) {
  stream?.on?.('error', () => undefined);
}

/** 启动前必须存在的编译产物清单（与 dist-check.ts 的 REQUIRED_DIST_MODULES 保持一致）。 */
const REQUIRED_DIST_MODULES = [
  'config.js',
  'health.js',
  'core-manager.js',
  'local-engine-env.js',
  'local-engine-manager.js',
  'status-view.js',
  'wait-page.js',
  'window-options.js',
  'menu.js',
  'logger.js',
  'preload.js',
  'shared.js',
  'dist-check.js',
  'main.js',
] as const;

/** 惰性加载的内部业务模块集合（类型仅供编译，运行时由 require 注入）。 */
interface InternalModules {
  loadConfig: typeof import('./config.js').loadConfig;
  probeHealthz: typeof import('./health.js').probeHealthz;
  isCoreReady: typeof import('./health.js').isCoreReady;
  CoreProcessManager: typeof import('./core-manager.js').CoreProcessManager;
  LocalEngineManager: typeof import('./local-engine-manager.js').LocalEngineManager;
  buildStatus: typeof import('./status-view.js').buildStatus;
  waitPageUrl: typeof import('./wait-page.js').waitPageUrl;
  buildWindowOptions: typeof import('./window-options.js').buildWindowOptions;
  buildShellMenu: typeof import('./menu.js').buildShellMenu;
  ShellLogger: typeof import('./logger.js').ShellLogger;
  missingDistModules: typeof import('./dist-check.js').missingDistModules;
}

type CoreProcessManager = import('./core-manager.js').CoreProcessManager;
type LocalEngineManager = import('./local-engine-manager.js').LocalEngineManager;
type ShellLogger = import('./logger.js').ShellLogger;

/** 早期错误日志（配置/日志模块初始化之前的崩溃先落这里）。打包态落用户目录，开发态落仓库 .tmp。 */
function earlyLogPath(): string {
  if (PACKAGED) return path.join(resolveUserDataDir(), 'logs', 'boot-error.log');
  const repoRoot = path.resolve(PACKAGE_DIR, '..', '..');
  return path.join(repoRoot, '.tmp', 'desktop-shell', 'boot-error.log');
}

let modules: InternalModules | null = null;
let fatalLogger: ShellLogger | null = null;
let controller: ShellController | null = null;
/** 同一进程内只允许弹一次受控提示，避免连环弹窗。 */
let fatalDialogShown = false;
/** 兜底流程是否已在进行中（防重入）。 */
let fatalHandling = false;

/** 自检模式判定（只看命令行，不依赖尚未加载的配置模块）。 */
function isSmokeRun(): boolean {
  return process.argv.includes('--smoke');
}

function describeError(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function writeEarlyFatal(context: string, err: unknown): void {
  const message = err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err);
  const line = `[${new Date().toISOString()}] FATAL ${context}: ${message}`;
  try {
    mkdirSync(path.dirname(earlyLogPath()), { recursive: true });
    appendFileSync(earlyLogPath(), `${line}\n`, 'utf8');
  } catch {
    // 日志写盘失败不阻断兜底流程
  }
  fatalLogger?.error('fatal', { context, error: message });
}

/**
 * 受控致命错误兜底：写早期日志 + 主进程日志，然后按模式提示并退出。
 * - 自检模式（--smoke）：零弹窗、静默退出，只留日志；
 * - 正常模式：最多弹一次中文受控提示，正文带崩溃上下文与日志绝对路径，方便用户自救；
 * 两种情况都不让 Electron 弹默认英文对话框。
 *
 * 防重入：兜底流程自身出错（例如日志写盘/管道异常）时只保证退出，绝不再次进入兜底递归。
 */
function handleFatal(context: string, err: unknown): void {
  if (fatalHandling) {
    app.exit(1);
    return;
  }
  fatalHandling = true;
  // 摘掉异常监听，防止“兜底里再抛错”重新回到这里
  process.removeAllListeners('uncaughtException');
  process.removeAllListeners('unhandledRejection');
  try {
    fatalLogger?.silenceConsole();
  } catch {
    // 忽略：仅影响控制台镜像
  }
  writeEarlyFatal(context, err);
  // DSH_DESKTOP_FATAL_DIALOG=0 可关闭受控提示（只留日志），便于无人值守/批量场景
  const dialogEnabled = process.env.DSH_DESKTOP_FATAL_DIALOG !== '0';
  if (dialogEnabled && !fatalDialogShown && !isSmokeRun()) {
    fatalDialogShown = true;
    try {
      const hint = PACKAGED
        ? '安装包内不含开发脚本；请把日志文件提交管理员排查。如需改门户/服务地址，可在用户目录放置 desktop.local.env，或设置 DSH_DESKTOP_* 环境变量。'
        : '若提示“编译产物不完整”，请先用 scripts\\desktop\\start-shell.ps1 启动（脚本会自动完整构建并做产物门禁）。';
      dialog.showErrorBox(
        'DSH 工作台启动失败',
        `【${context}】${describeError(err)}\n\n日志：${earlyLogPath()}\n\n${hint}`,
      );
    } catch {
      // 提示失败不阻断兜底：日志已落盘
    }
  }
  // 崩溃路径同样先尽力回收本壳自管子进程（旧单 core + 本地整栈），再退出；
  // 回收失败不阻断退出，外部实例不在托管表内、不受影响。
  void (controller?.shutdown() ?? Promise.resolve()).finally(() => app.exit(1));
}

process.on('uncaughtException', (err) => handleFatal('未捕获异常', err));
process.on('unhandledRejection', (reason) => handleFatal('未处理的 Promise 拒绝', reason));

/** 惰性加载全部内部业务模块；任一 require 失败由调用方兜底写日志退出。 */
/* eslint-disable @typescript-eslint/no-require-imports -- 惰性加载为刻意保留的 CommonJS require：
   必须先通过产物齐全性校验，再加载内部业务模块，残缺产物不得进入主进程初始化。 */
function loadInternalModules(): InternalModules {
  return {
    loadConfig: require('./config.js').loadConfig,
    probeHealthz: require('./health.js').probeHealthz,
    isCoreReady: require('./health.js').isCoreReady,
    CoreProcessManager: require('./core-manager.js').CoreProcessManager,
    LocalEngineManager: require('./local-engine-manager.js').LocalEngineManager,
    buildStatus: require('./status-view.js').buildStatus,
    waitPageUrl: require('./wait-page.js').waitPageUrl,
    buildWindowOptions: require('./window-options.js').buildWindowOptions,
    buildShellMenu: require('./menu.js').buildShellMenu,
    ShellLogger: require('./logger.js').ShellLogger,
    missingDistModules: require('./dist-check.js').missingDistModules,
  };
}

class ShellController {
  private cfg!: ShellConfig;
  private logger!: ShellLogger;
  private manager!: CoreProcessManager;
  private localManager!: LocalEngineManager;
  private win: BrowserWindow | null = null;
  private source: CoreSource = 'unknown';
  private timer: NodeJS.Timeout | null = null;
  private startAt = Date.now();
  private navigating = false;
  private pollInFlight = false;
  private settled = false;

  /** 懒初始化：配置解析与日志建目录都在 whenReady 的 try 块内完成，避免 ready 前任一抛错变英文对话框。 */
  private init(): void {
    if (!modules) throw new Error('内部模块尚未加载');
    const userDataDir = resolveUserDataDir();
    this.cfg = modules.loadConfig({
      packageDir: PACKAGE_DIR,
      env: process.env,
      argv: process.argv,
      packaged: PACKAGED,
      userDataDir,
    });
    // 打包态日志落用户目录；开发态保持现状：仓库 .tmp/desktop-shell。
    const logDir = PACKAGED
      ? path.join(this.cfg.userDataDir, 'logs')
      : path.join(this.cfg.coreSpawn.repoRoot, '.tmp', 'desktop-shell');
    this.logger = new modules.ShellLogger(path.join(logDir, 'shell.log'));
    this.manager = new modules.CoreProcessManager();
    this.localManager = new modules.LocalEngineManager();
    fatalLogger = this.logger;
  }

  async start(): Promise<void> {
    this.init();
    this.logger.info('shell_boot', {
      portalUrl: this.cfg.portalUrl,
      coreUrl: this.cfg.coreUrl,
      autoStartCore: this.cfg.autoStartCore,
      smoke: this.cfg.smoke,
    });

    const preloadPath = path.join(__dirname, 'preload.js');
    const options = modules!.buildWindowOptions();
    this.win = new BrowserWindow({
      ...options,
      show: !this.cfg.smoke,
      webPreferences: { ...options.webPreferences, preload: preloadPath },
    });

    this.win.webContents.on('did-finish-load', () => {
      const url = this.win?.webContents.getURL() ?? '';
      // 内嵌等待页是 data: URL，正文会撑爆日志且无诊断价值，只记来源类型
      const urlForLog = url.startsWith('data:') ? 'data:(内嵌等待页)' : url;
      this.logger.info('page_loaded', { url: urlForLog, title: this.win?.getTitle() ?? '' });
    });
    this.win.webContents.on('did-fail-load', (_event, code, desc) => {
      this.logger.warn('page_load_failed', { code, desc });
    });
    this.win.on('closed', () => {
      this.win = null;
    });

    Menu.setApplicationMenu(
      modules!.buildShellMenu({
        openPortal: () => this.navigatePortal(),
        stopCore: () => void this.stopCore(),
        retry: () => void this.retry(),
        showAbout: () => this.showAbout(),
      }),
    );

    await this.win.loadURL(modules!.waitPageUrl());
    this.logger.info('wait_page_loaded', { title: this.win.getTitle() });

    ipcMain.on('shell:retry', () => void this.retry());
    ipcMain.on('shell:open-portal', () => this.navigatePortal());
    ipcMain.on('shell:stop-core', () => void this.stopCore());

    await this.runCycle();
  }

  /** 一轮探测 + 必要时拉起 + 进入轮询。 */
  private async runCycle(): Promise<void> {
    this.clearTimer();
    this.startAt = Date.now();
    this.settled = false;

    const health = await this.probe();
    if (health.reachable) {
      this.source = 'external';
      this.logger.info('core_external_detected', { coreUrl: this.probeUrl() });
    } else if (this.cfg.localEngine.enabled) {
      // 本地形态：bridge + platform-core 整栈由本壳自管；旧的单 coreSpawn 路径不再重复拉起。
      const outcome = await this.localManager.ensureStarted(
        this.cfg.localEngine,
        this.cfg.coreSpawn.repoRoot,
        this.cfg.coreSpawn.nodePath,
        health.reachable,
        this.cfg.readyTimeoutMs,
        this.logger,
      );
      if (outcome.spawned) {
        this.source = 'owned';
        this.logger.info('local_engine_owned_spawned', {
          bridgePid: outcome.bridgePid,
          platformPid: outcome.platformPid,
          reason: outcome.reason,
        });
      } else {
        this.source = 'none';
        this.logger.warn('local_engine_spawn_unavailable', { reason: outcome.reason });
      }
    } else if (this.cfg.autoStartCore) {
      const outcome = await this.manager.ensureStarted(this.cfg.coreSpawn, health.reachable, this.logger);
      if (outcome.spawned && outcome.pid !== undefined) {
        this.source = 'owned';
        this.logger.info('core_owned_spawned', {
          pid: outcome.pid,
          mode: outcome.mode ?? 'direct',
          reason: outcome.reason,
        });
      } else {
        this.source = 'none';
        this.logger.warn('core_spawn_unavailable', { reason: outcome.reason });
      }
    } else {
      this.source = 'none';
      this.logger.info('core_not_reachable', { autoStartCore: false });
    }

    this.scheduleTick();
  }

  private scheduleTick(): void {
    if (this.settled) return;
    this.timer = setTimeout(() => void this.tick(), this.cfg.pollIntervalMs);
  }

  private async tick(): Promise<void> {
    if (!this.win || this.pollInFlight) return;
    this.pollInFlight = true;
    try {
      const health = await this.probe();
      const elapsed = Date.now() - this.startAt;
      const timedOut = elapsed > this.cfg.readyTimeoutMs;
      const status = modules!.buildStatus(
        {
          health,
          source: this.source,
          timedOut,
          autoStartCore: this.cfg.autoStartCore,
          ownedPids: this.allOwnedPids(),
          elapsedMs: elapsed,
        },
        this.cfg.portalUrl,
        this.cfg.coreUrl,
      );
      this.pushStatus(status);

      if (modules!.isCoreReady(health)) {
        this.settled = true;
        this.onReady(status);
        return;
      }
      if (timedOut) {
        this.settled = true;
        this.logger.warn('ready_timeout', {
          source: this.source,
          elapsedMs: elapsed,
          error: health.error ?? '',
        });
        if (this.cfg.smoke) this.exitSmoke(status);
        return;
      }
      this.scheduleTick();
    } finally {
      this.pollInFlight = false;
    }
  }

  private onReady(status: ShellStatus): void {
    this.logger.info('core_ready', { source: this.source, adapter: status.adapter, healthz: status.healthzRaw });
    this.pushStatus(status);
    // 自检（smoke）模式只做探测与状态记录、静默退出，不触发门户导航，避免退出竞态产生导航噪音。
    if (!this.navigating && !this.cfg.smoke) {
      this.navigating = true;
      setTimeout(() => this.navigatePortal(), 800);
    }
    if (this.cfg.smoke) this.exitSmoke(status);
  }

  /** 探测目标：本地形态启用时探自管 platform-core 端口；否则沿用既有 coreUrl（外部实例口径不变）。 */
  private probeUrl(): string {
    return this.cfg.localEngine.enabled
      ? `http://${this.cfg.localEngine.host}:${this.cfg.localEngine.platformPort}`
      : this.cfg.coreUrl;
  }

  private probe(): Promise<HealthzResult> {
    return modules!.probeHealthz(this.probeUrl(), this.cfg.healthPath, PROBE_TIMEOUT_MS);
  }

  /** 本壳自管 PID 汇总（旧单 core + 本地整栈）；外部实例不在两个管理器表内。 */
  private allOwnedPids(): number[] {
    return [...this.manager.ownedPids, ...this.localManager.ownedPids];
  }

  private pushStatus(status: ShellStatus): void {
    this.win?.webContents.send('shell:status', status);
  }

  private navigatePortal(): void {
    if (!this.win) return;
    this.logger.info('portal_navigate', { url: this.cfg.portalUrl });
    this.win.loadURL(this.cfg.portalUrl).catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error('portal_navigate_failed', { error: message });
    });
  }

  private async stopCore(): Promise<void> {
    const pids = this.allOwnedPids();
    if (pids.length === 0) {
      this.logger.info('stop_core_skipped', { reason: '无自管子进程；外部实例不由本壳停止' });
      return;
    }
    this.logger.info('stop_core_requested', { pids });
    await this.manager.stopOwned(this.logger);
    await this.localManager.stopOwned(this.logger);
    this.source = 'none';
    const health = await this.probe();
    const status = modules!.buildStatus(
      {
        health,
        source: 'none',
        timedOut: false,
        autoStartCore: this.cfg.autoStartCore,
        ownedPids: [],
        elapsedMs: Date.now() - this.startAt,
      },
      this.cfg.portalUrl,
      this.cfg.coreUrl,
    );
    this.pushStatus(status);
  }

  private async retry(): Promise<void> {
    this.logger.info('manual_retry');
    this.navigating = false;
    if (this.win) {
      await this.win.loadURL(modules!.waitPageUrl()).catch(() => undefined);
    }
    await this.runCycle();
  }

  private showAbout(): void {
    // 不弹原生对话框；形态说明仅记日志，桌面零打扰。
    this.logger.info('about_opened', {
      detail: '桌面端为门户轻外壳 + 本地引擎管理入口；会话由门户承担，本壳不自研会话 UI。',
    });
  }

  private exitSmoke(status: ShellStatus): void {
    this.logger.info('smoke_terminal', { phase: status.phase, ownedPids: status.ownedPids });
    setTimeout(() => {
      void this.manager.stopOwned(this.logger)
        .finally(() => this.localManager.stopOwned(this.logger))
        .finally(() => app.exit(0));
    }, 800);
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  async shutdown(): Promise<void> {
    await this.manager.stopOwned(this.logger);
    await this.localManager.stopOwned(this.logger);
  }
}

let quitting = false;

app.whenReady().then(() => {
  void (async () => {
    try {
      // 1) 产物齐全性前置校验：只做文件存在性判断，不 require 任何内部模块。
      const missing = REQUIRED_DIST_MODULES.filter((name) => !existsDistModule(name));
      if (missing.length > 0) {
        throw new Error(
          `编译产物不完整，缺少模块：${missing.join('、')}。请先执行 pnpm --filter @dsh/desktop build 完整构建。`,
        );
      }
      // 2) 校验通过后再惰性加载内部业务模块。
      modules = loadInternalModules();
      controller = new ShellController();
      await controller.start();
    } catch (err) {
      handleFatal('启动引导失败', err);
    }
  })();
});

function existsDistModule(name: string): boolean {
  return existsSync(path.join(__dirname, name));
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', (event) => {
  if (quitting) return;
  quitting = true;
  event.preventDefault();
  void (controller?.shutdown() ?? Promise.resolve()).finally(() => app.exit(0));
});
