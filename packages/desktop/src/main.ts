import { app, BrowserWindow, ipcMain, Menu, dialog } from 'electron';
import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { loadConfig, type ShellConfig } from './config.js';
import { probeHealthz, isCoreReady, type HealthzResult } from './health.js';
import { CoreProcessManager } from './core-manager.js';
import { buildStatus } from './status-view.js';
import { waitPageUrl } from './wait-page.js';
import { buildWindowOptions } from './window-options.js';
import { buildShellMenu } from './menu.js';
import { ShellLogger } from './logger.js';
import { missingDistModules } from './dist-check.js';
import type { CoreSource, ShellStatus } from './shared.js';

/**
 * DSH 桌面壳（P0 可演示版）。
 * 定位：门户的轻外壳 + 本地引擎管理入口；不自研会话 UI（会话层由 LibreChat 二开承担）。
 * 收口纪律：只启停本壳自己拉起的子进程；外部共享实例（3080/3100/27017 等）只读探测，不杀不停。
 *
 * 崩溃弹窗收口：模块加载/引导阶段的任何异常都走受控兜底（写日志 + 至多一次中文提示），
 * 不再触发 Electron 默认英文 “A javascript error occurred in the main process” 对话框。
 */

const PACKAGE_DIR = path.resolve(__dirname, '..');
const PROBE_TIMEOUT_MS = 3000;

/** 早期错误日志（配置/日志模块初始化之前的崩溃先落这里） */
function earlyLogPath(): string {
  const repoRoot = path.resolve(PACKAGE_DIR, '..', '..');
  return path.join(repoRoot, '.tmp', 'desktop-shell', 'boot-error.log');
}

let fatalDialogShown = false;
let fatalLogger: ShellLogger | null = null;
let controller: ShellController | null = null;

function isSmoke(): boolean {
  return process.argv.includes('--smoke') || process.env.DSH_DESKTOP_SMOKE === '1';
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

/** 受控致命错误兜底：写日志 + 至多一次中文提示；smoke 模式静默退出，不弹窗、不留窗口。 */
function handleFatal(context: string, err: unknown): void {
  writeEarlyFatal(context, err);
  const message = err instanceof Error ? err.message : String(err);
  if (!isSmoke() && !fatalDialogShown) {
    fatalDialogShown = true;
    dialog.showErrorBox(
      'DSH 工作台启动失败',
      `桌面壳遇到无法恢复的错误（${context}）。\n${message}\n\n详情日志：${earlyLogPath()}`,
    );
  }
  app.exit(1);
}

process.on('uncaughtException', (err) => handleFatal('未捕获异常', err));
process.on('unhandledRejection', (reason) => handleFatal('未处理的 Promise 拒绝', reason));

class ShellController {
  private cfg!: ShellConfig;
  private logger!: ShellLogger;
  private readonly manager = new CoreProcessManager();
  private win: BrowserWindow | null = null;
  private source: CoreSource = 'unknown';
  private timer: NodeJS.Timeout | null = null;
  private startAt = Date.now();
  private navigating = false;
  private pollInFlight = false;
  private settled = false;

  /** 懒初始化：配置解析与日志建目录都在 whenReady 的 try 块内完成，避免 ready 前任一抛错变英文对话框。 */
  private init(): void {
    this.cfg = loadConfig({ packageDir: PACKAGE_DIR, env: process.env, argv: process.argv });
    const logDir = path.join(this.cfg.coreSpawn.repoRoot, '.tmp', 'desktop-shell');
    this.logger = new ShellLogger(path.join(logDir, 'shell.log'));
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
    const options = buildWindowOptions();
    this.win = new BrowserWindow({
      ...options,
      show: !this.cfg.smoke,
      webPreferences: { ...options.webPreferences, preload: preloadPath },
    });

    this.win.webContents.on('did-finish-load', () => {
      this.logger.info('page_loaded', { url: this.win?.webContents.getURL() ?? '', title: this.win?.getTitle() ?? '' });
    });
    this.win.webContents.on('did-fail-load', (_event, code, desc) => {
      this.logger.warn('page_load_failed', { code, desc });
    });
    this.win.on('closed', () => {
      this.win = null;
    });

    Menu.setApplicationMenu(
      buildShellMenu({
        openPortal: () => this.navigatePortal(),
        stopCore: () => void this.stopCore(),
        retry: () => void this.retry(),
        showAbout: () => this.showAbout(),
      }),
    );

    await this.win.loadURL(waitPageUrl());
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
      this.logger.info('core_external_detected', { coreUrl: this.cfg.coreUrl });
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
      const status = buildStatus(
        {
          health,
          source: this.source,
          timedOut,
          autoStartCore: this.cfg.autoStartCore,
          ownedPids: this.manager.ownedPids,
          elapsedMs: elapsed,
        },
        this.cfg.portalUrl,
        this.cfg.coreUrl,
      );
      this.pushStatus(status);

      if (isCoreReady(health)) {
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
    if (!this.navigating) {
      this.navigating = true;
      setTimeout(() => this.navigatePortal(), 800);
    }
    if (this.cfg.smoke) this.exitSmoke(status);
  }

  private probe(): Promise<HealthzResult> {
    return probeHealthz(this.cfg.coreUrl, this.cfg.healthPath, PROBE_TIMEOUT_MS);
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
    const pids = this.manager.ownedPids;
    if (pids.length === 0) {
      this.logger.info('stop_core_skipped', { reason: '无自管子进程；外部实例不由本壳停止' });
      return;
    }
    this.logger.info('stop_core_requested', { pids });
    await this.manager.stopOwned(this.logger);
    this.source = 'none';
    const health = await this.probe();
    const status = buildStatus(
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
      await this.win.loadURL(waitPageUrl()).catch(() => undefined);
    }
    await this.runCycle();
  }

  private showAbout(): void {
    void dialog.showMessageBox({
      title: '关于 DSH 工作台',
      message: 'DSH 工作台',
      detail: '桌面端为门户轻外壳 + 本地引擎管理入口；会话由门户承担，本壳不自研会话 UI。',
    });
  }

  private exitSmoke(status: ShellStatus): void {
    this.logger.info('smoke_terminal', { phase: status.phase, ownedPids: status.ownedPids });
    setTimeout(() => {
      void this.manager.stopOwned(this.logger).finally(() => app.exit(0));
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
  }
}

let quitting = false;

app.whenReady().then(() => {
  void (async () => {
    try {
      const missing = missingDistModules(__dirname);
      if (missing.length > 0) {
        throw new Error(
          `编译产物不完整，缺少模块：${missing.join('、')}。请先执行 pnpm --filter @dsh/desktop build 完整构建。`,
        );
      }
      controller = new ShellController();
      await controller.start();
    } catch (err) {
      handleFatal('启动引导失败', err);
    }
  })();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', (event) => {
  if (quitting) return;
  quitting = true;
  event.preventDefault();
  void (controller?.shutdown() ?? Promise.resolve()).finally(() => app.exit(0));
});
