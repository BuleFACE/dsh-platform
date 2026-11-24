import { contextBridge, ipcRenderer } from 'electron';

/**
 * 渲染进程 ↔ 主进程桥接（contextIsolation 开启，仅暴露白名单方法）。
 * 状态推送：主进程 → 渲染进程 `shell:status`；
 * 动作指令：渲染进程 → 主进程 `shell:retry` / `shell:open-portal` / `shell:stop-core`。
 * 渲染进程不接触 Node 能力，nodeIntegration 保持关闭。
 */
contextBridge.exposeInMainWorld('dshShell', {
  onStatus: (callback: (status: unknown) => void): void => {
    ipcRenderer.on('shell:status', (_event, payload: unknown) => callback(payload));
  },
  retry: (): void => {
    ipcRenderer.send('shell:retry');
  },
  openPortal: (): void => {
    ipcRenderer.send('shell:open-portal');
  },
  stopCore: (): void => {
    ipcRenderer.send('shell:stop-core');
  },
});
