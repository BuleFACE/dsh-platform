import { app, BrowserWindow } from 'electron';
import { buildWindowOptions } from './window-options.js';

/**
 * Electron 33 占位壳（Phase 0）。
 * 定位：桌面端只做“门户的轻量外壳 + 本地引擎管理入口”，
 * 不自研会话 UI（会话层由 LibreChat 二开承担）。
 */
function createWindow(): void {
  const win = new BrowserWindow(buildWindowOptions());
  void win.loadURL('about:blank');
}

app.whenReady().then(() => {
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
