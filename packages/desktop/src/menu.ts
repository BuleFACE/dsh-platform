import { Menu, type MenuItemConstructorOptions } from 'electron';

/**
 * 原生管理菜单：打开门户 / 停止本地服务（仅自管）/ 重新探测 / 关于。
 * 动作均由主进程控制器兜底校验，菜单本身不持有进程状态。
 */

export interface MenuActions {
  openPortal: () => void;
  stopCore: () => void;
  retry: () => void;
  showAbout: () => void;
}

export function buildShellMenu(actions: MenuActions): Menu {
  const template: MenuItemConstructorOptions[] = [
    {
      label: '门户',
      submenu: [
        { label: '打开门户', accelerator: 'CmdOrCtrl+O', click: () => actions.openPortal() },
      ],
    },
    {
      label: '本地服务',
      submenu: [
        { label: '停止本地服务（仅本壳自管进程）', click: () => actions.stopCore() },
        { label: '重新探测服务状态', click: () => actions.retry() },
      ],
    },
    {
      label: '帮助',
      submenu: [{ label: '关于 DSH 工作台', click: () => actions.showAbout() }],
    },
  ];
  return Menu.buildFromTemplate(template);
}
