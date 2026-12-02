# 本地形态实验栈启停脚本

在本机 Windows 上把「本地形态」整条栈跑通：`engine-bridge(8101)` → 本机便携 `dsh`，
`platform-core(3111)` 以 `resolver=static` + `adapter=dsh-bridge` + `baseUrl=http://127.0.0.1:8101`
接到桥；调度器 URL 显式置空，整链不经过测试 VM。

## 前置条件

- `packages/engine-bridge`、`packages/platform-core`、`packages/shared` 已离线编译出 `dist/`
  （编译用仓库同级便携 Node，禁止联网装包）；
- 端口 8101、3111 空闲；脚本检测到占用直接报错，不碰现有在跑实例；
- `config/engine.local.env` 提供 `DOUBAO_API_KEY`；`config/admin.local.env` 的管理端令牌可选。
  凭据只在脚本运行时读入子进程环境，不回显、不落日志、不写进被跟踪文件。

## 复跑命令

```powershell
# 启动（bridge + platform-core，写 pid 文件，等待两个 healthz 就绪）
pwsh scripts\local-engine\start.ps1

# 停止（按进程树回收 + 孤儿 dsh 兜底 + 端口释放核验）
pwsh scripts\local-engine\stop.ps1
```

## 端口与地址

| 角色 | 地址 | 说明 |
|---|---|---|
| platform-core 门面 | `http://127.0.0.1:3111` | OpenAI 兼容入口 `/v1/chat/completions`，Bearer = 本地占位令牌 |
| engine-bridge | `http://127.0.0.1:8101` | 桥内部端点 `X-Internal-Token` = 同一本地占位令牌 |
| dsh 运行时 | 本机 `runtime/dsh` | 便携 Node 拉起 `lib/bin.js`，`DSH_HOME=runtime/.dsh-home` |

> 桥源码 `main.ts` 绑定 `0.0.0.0`（既有实现，本地形态不改语义）；实验只经 `127.0.0.1` 回环访问。

## 配置口径（全部环境变量 / 配置覆盖，不改源码）

platform-core：

- `DSH_ENV=local`
- `DSH__ENGINE__ADAPTER=dsh-bridge`
- `DSH__ENGINE__RESOLVER=static`
- `DSH__ENGINE__BASEURL=http://127.0.0.1:8101`
- `DSH__ENGINE__SCHEDULERURL=`（显式置空）
- `DSH__ARCHIVE__INTERNALTOKEN` / `DSH__FACADE__APIKEY`：本地占位令牌（非密钥）
- 归档本地存储指向证据目录 `archive-store/`；工作区根指向证据目录 `workspace/`

engine-bridge：

- `DSH_BIN` = 便携 Node；`DSH_BIN_ARGS` = dsh 入口 `lib/bin.js`（引号感知 argv）
- `DSH_PATCH_PATH` = `runtime/dsh/config/patch.yml`
- `DSH_WORKSPACE_ROOT` = 证据目录 `workspace/`
- `DSH_ARCHIVE_PLATFORM_URL=http://127.0.0.1:3111`
- `DSH_BRIDGE_PASSTHROUGH_ENV=DSH_HOME`

## 目录与产物

- 证据根：`_probe/local-engine-20261125/`（`_probe/` 已被 `.gitignore` 覆盖，不入库）
  - `workspace/`：dsh 会话工作区（每会话子目录）
  - `archive-store/`：平台侧本地产物存储（内容寻址）
  - `logs/`：bridge / platform-core 启动与运行日志
  - `state/`：pid 文件、注入变量名清单（不含值）
  - `evidence/`：连接采样、对话原文、产物 sha256 对照

## 边界

- 不改门户、不动门户三态与工作区契约；不改 platform-core 源码（只走配置/环境变量）；
- 桥侧源码改动由上游完成，本脚本只编译产物、不改语义；
- 不连 `192.168.11.x` 生产网段；不 push / commit / stash；不杀现有在跑实例。
