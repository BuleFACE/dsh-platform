export interface DesktopShellConfig {
  title: string;
  width: number;
  height: number;
  minWidth: number;
  minHeight: number;
}

export const DEFAULT_SHELL_CONFIG: DesktopShellConfig = {
  title: 'DSH 工作台',
  width: 1280,
  height: 800,
  minWidth: 960,
  minHeight: 640,
};

/**
 * 纯函数：根据外壳配置生成 BrowserWindow 选项，便于单测与后续多窗口复用。
 * 安全基线：默认关闭 nodeIntegration、开启 contextIsolation。
 */
export function buildWindowOptions(config: DesktopShellConfig = DEFAULT_SHELL_CONFIG) {
  return {
    title: config.title,
    width: config.width,
    height: config.height,
    minWidth: config.minWidth,
    minHeight: config.minHeight,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  };
}
