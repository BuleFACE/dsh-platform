# mock → VM dsh 引擎切换：前置勘察与回滚预案（2026-11-24）

> 任务性质：只读勘察 + 回滚预案。本次勘察**未修改**任何现有配置文件、未重启任何进程、未改动运行中服务。
> 新增产物仅两份：本报告 `docs/dsh-engine-switch-rollback-prep.md`、回滚脚本 `scripts/rollback-platform-core-to-mock.ps1`。
> 口径：三种运行形态共用一套代码，环境差异只走配置 overlay / 环境变量，代码零改动；凭据不入库。

## 0. 勘察时点实测状态

| 项 | 实测 |
| --- | --- |
| platform-core :3100 | PID 3868，命令行 `node packages/platform-core/dist/main.js`，工作目录仓库根 |
| `/healthz` | `env=test`，`adapter=dsh-bridge`，`engine.ok=false`，`detail=TypeError: fetch failed` |
| 启动包装 | `.tmp/start-platform-dsh.ps1`（未跟踪，`.tmp/` 被 gitignore）；注入变量名清单 `.tmp/dsh-bridge-run/post-env-names.txt` |
| 已注入进程环境 | `DSH_ENV=test`、`DSH__SERVER__PORT=3100`、`DSH__FACADE__APIKEY=<占位>`、`DSH__ENGINE__SCHEDULERTOKEN=<凭据文件读入>` |
| `config/local.yaml` | git diff 为空，仍是 mock 基线，**未被改动** |
| 门户 :3080 / Mongo :27017 | 未触碰 |

说明：任务给定的起点口径是 `env=local / adapter=mock`；勘察期间 3100 实例已被另一会话经 `.tmp` 包装脚本切到 `test / dsh-bridge`。下文配置机制与回滚脚本两种状态都覆盖。
健康检查 `fetch failed` 是 dsh-bridge `healthCheck` 回退到 `engine.baseUrl`（test.yaml 为 `http://127.0.0.1:8100`，本机无监听）所致，**不等同于 scheduler allocate 失败**；scheduler 链路实测见 §2。

## 1. 配置加载机制（键名级）

### 1.1 加载链路（源码核实）

- 入口：`packages/platform-core/src/config/config.module.ts`
  - 配置目录：环境变量 `DSH_CONFIG_DIR` 优先；缺省 `path.resolve(__dirname, '../../../../config')`，即仓库根 `config/`。
  - 环境名：`DSH_ENV`，缺省 `local`。
  - `envVars` 直接取 `process.env`。**platform-core 不加载任何 `.env` 文件**（包内无 dotenv 引用）；`config/local.env` 只是参考清单，必须由启动包装脚本读入后导出到进程环境才生效。
- 加载器：`packages/platform-core/src/config/config.loader.ts` → `loadConfig()`
  1. 读 `config/base.yaml`；
  2. 深合并 `config/<DSH_ENV>.yaml`（**只读这一个** overlay 文件；文件不存在且 `env≠base` 直接报错）；
  3. 叠 `DSH__*` 环境变量（最高优先级）；
  4. `validate()` 启动守卫校验。
- 合并语义：深合并；**数组整体替换**（不逐项合并）；键名规范化（转小写、去掉 `_`/`-`）后归并，camelCase 与 snake_case 互认。
- 优先级（高 → 低）：`DSH__*` 环境变量 ＞ `<env>.yaml` ＞ `base.yaml`。

### 1.2 engine 段真实键路径

| yaml 键路径 | 环境变量（两种写法同效） | 取值 |
| --- | --- | --- |
| `engine.adapter` | `DSH__ENGINE__ADAPTER` | `mock` ｜ `dsh-bridge` |
| `engine.resolver` | `DSH__ENGINE__RESOLVER` | `static` ｜ `scheduler` |
| `engine.baseUrl` | `DSH__ENGINE__BASEURL` ／ `DSH__ENGINE__BASE_URL` | static 解析器使用 |
| `engine.schedulerUrl` | `DSH__ENGINE__SCHEDULERURL` ／ `DSH__ENGINE__SCHEDULER_URL` | scheduler 解析器使用 |
| `engine.schedulerToken` | `DSH__ENGINE__SCHEDULERTOKEN` ／ `DSH__ENGINE__SCHEDULER_TOKEN` | 请求头 `X-Scheduler-Token` |
| `engine.timeoutMs` | `DSH__ENGINE__TIMEOUTMS` | 请求超时 |
| `engine.stream.heartbeatMs` / `idleTimeoutMs` | `DSH__ENGINE__STREAM__HEARTBEATMS` 等 | 流式心跳/空闲 |
| `engine.paths.openSession` / `stream` / `closeSession` | `DSH__ENGINE__PATHS__OPENSESSION` 等 | 桥路径模板 |

键名覆盖有效性已被单测覆盖：`src/config/config.loader.test.ts:232-249`（`DSH__ENGINE__SCHEDULERTOKEN` 与 snake 写法均映射到 `engine.schedulerToken`）。
注意：旧文档 `docs/engine-adapter-phase1.md` §343/§389 称 camelCase 键不能走环境变量覆盖，**该结论已过时**，以当前代码与测试为准。

### 1.3 不改代码的注入方式：可行 / 不可行

- ✅ **环境变量 `DSH__<SECTION>__<KEY>`**：最高优先级，双下划线分层；值经 coerce（`true`/`false`/数字/字符串）。注凭据首选。
- ✅ **改跟踪的 `<env>.yaml`**：可行，但凭据禁止入库，不推荐。
- ✅ **新增具名 overlay 文件 + `DSH_ENV`**：例如新建 `config/vmlocal.yaml` 后以 `DSH_ENV=vmlocal` 启动。注意 gitignore 只覆盖 `*.local.yaml` / `*.local.env`，自造文件名不会被忽略，需自行确认不提交。
- ❌ **第二个自动叠加的 overlay 文件**：代码不支持。loader 只读 `<DSH_ENV>.yaml` 一个 overlay。`config/test.yaml:46` 注释提到的 `config/test.local.yaml` 在当前版本**不会被自动加载**。
- ⚠️ **`*.local.env` 文件**：loader 不解析；须由启动包装脚本（现有 `.tmp/start-platform-dsh.ps1` 即此模式）读取后 `$env:` 导出，或部署环境注入。

### 1.4 切换时必须同时出现的字段（避免半残）

- `adapter=mock`：resolver / baseUrl / token 均不参与，`MockEngineAdapter` 无外部依赖。
- `adapter=dsh-bridge` + `resolver=static`：必须有可达的 `engine.baseUrl`。
- `adapter=dsh-bridge` + `resolver=scheduler`：必须同时具备非空 `engine.schedulerUrl` 与 `engine.schedulerToken`；`baseUrl` 仅作 healthCheck 回退地址，不参与 allocate/release。
- 非 local 环境启动守卫（`validate()`，缺任一即拒启）：
  - `engine.schedulerToken` 非空；
  - `fourlib.pg.url` 非空；
  - `facade.apiKey` 非空（无逃生舱）；
  - `mcp.fragment.hmacSecret` 非空；
  - `archive.internalToken` 非空；
  - `audit.ingestToken` / `audit.adminToken` 非空，除非 `audit.allowNoAuth=true`（`test.yaml` 已置 true，仅限内网联调）。
- 两种切法：
  - **A. 保持 `DSH_ENV=local` 切引擎**：绕开上述非 local 守卫（local 空凭据只打 WARN），只注 `DSH__ENGINE__ADAPTER/RESOLVER/SCHEDULERURL/SCHEDULERTOKEN`。改动面最小，回滚最干净。
  - **B. `DSH_ENV=test`**：继承 test.yaml 的 `dsh-bridge/scheduler/schedulerUrl`，但必须补齐 `facade.apiKey` 等（现状启动器用 `DSH__FACADE__APIKEY` 占位 + test.yaml 内 hmacSecret/internalToken 占位通过守卫）；同时 test.yaml 会把 `facade.toolCallMode` 置 `suppress`、暖池基线 `min/size=2`。

## 2. 调度器 token 合法来源（只读摸清，报告不落明文）

### 2.1 VM 实测链路（192.168.66.10，k3s，只读）

- **Secret**：namespace `dsh-scheduler`，name `scheduler-token`，type `Opaque`，单 key `token`；值长度 22。明文与 base64 均不在本报告记录。
- **Deployment**：`scheduler`（ns `dsh-scheduler`）容器 env `DSH__TOKEN` ← `secretKeyRef: scheduler-token/token`，`optional:false`（Secret 缺失 fail-fast）；`envFrom` ConfigMap `scheduler-config`（32 个键，**无任何 token 类键**）。
- Pod 内环境变量名核对：`DSH__TOKEN` 存在；其余为 ConfigMap 下发的 `DSH__K8S__*` / `DSH__WARM_POOL__*` 等。
- 鉴权实测：

| 请求 | 结果 |
| --- | --- |
| `GET http://192.168.66.10:30820/healthz`（无鉴权） | 200 `{"ok":true,"ready":2,"max":8}` |
| `GET /v1/status`（无头） | 401 `{"error":{"code":"unauthorized","message":"missing or invalid X-Scheduler-Token"}}` |
| `GET /v1/status`（带正确 token） | 200，返回 pool / sessions / instances / queue / audit 快照 |
| 本机 Windows → 调度器 healthz | 200；`/v1/status` 无头 401，网络可达 |

### 2.2 不把明文写进仓库的取法与注入

- 唯一来源：上述 k3s Secret。只读取数（paramiko 登 VM 后执行，或 VM 上直接执行）：
  ```bash
  kubectl -n dsh-scheduler get secret scheduler-token -o jsonpath='{.data.token}' | base64 -d
  ```
- 注入方式（二选一，均不落仓库）：
  1. **未跟踪凭据文件 + 包装脚本**：文件 `config/scheduler.local.env`（已被 `.gitignore` 的 `*.local.env` 规则忽略），内容仅一行 `DSH__ENGINE__SCHEDULERTOKEN=<值>`；启动脚本解析后导出到子进程环境。现有 `.tmp/start-platform-dsh.ps1` 即此模式，可复用。
  2. **会话内临时注入**：启动前在当前 PowerShell 会话取数并 `$env:DSH__ENGINE__SCHEDULERTOKEN = <值>`，随会话销毁；不写 yaml、不写日志、不进交付包。
- 禁止：token 写入 `config/*.yaml`、`deploy/` 清单、文档示例、交付包；`config/test.yaml` 中只允许保留占位符 `REPLACE_WITH_SCHEDULER_TOKEN`。
- 排查备注：token 在集群内只有 Secret 一处；ConfigMap、PVC 状态文件均未存第二份。仓库脚本里出现的测试期默认值属于历史遗留，见 §4 基线。

## 3. 回滚预案

### 3.1 回滚脚本

- 绝对路径：`D:\DoubaoRepo\DSH产品化重构\scripts\rollback-platform-core-to-mock.ps1`
- 执行：
  ```powershell
  # 正式回滚
  pwsh -NoProfile -ExecutionPolicy Bypass -File scripts\rollback-platform-core-to-mock.ps1

  # 预演（不改文件、不杀进程、不重启，只打印动作）
  pwsh -NoProfile -ExecutionPolicy Bypass -File scripts\rollback-platform-core-to-mock.ps1 -DryRun
  ```
- 动作顺序：
  1. 校验入口 `packages/platform-core/dist/main.js`、便携 node、`config/local.yaml` 存在；
  2. 还原 `config/local.yaml` 到 HEAD（**仅这一个文件**，不动 base/test/prod），并断言内容含 `adapter: mock`；
  3. 剔除当前会话的 `DSH_ENV` 与全部 `DSH__*`；
  4. 反查 3100 端口占用进程，命令行必须匹配 `platform-core/dist/main.js`，匹配不上即中止（不误杀）；
  5. 以剔除 `DSH_ENV`/`DSH__*` 的干净环境重启 `node packages/platform-core/dist/main.js`（工作目录仓库根，日志 `.tmp/rollback-platform-core.log`）；
  6. 轮询 `/healthz`（30s 超时），断言 `env=local` 且 `adapter=mock`，通过即结束。
- 边界：只回滚 platform-core；门户 :3080、Mongo :27017 不需重启；不触碰 VM 与 192.168.11.x 网段。
- 前置假设（已核实）：`config/local.yaml` 被 git 跟踪，且 HEAD 版本即 mock 基线（`git diff -- config/local.yaml` 为空）。

### 3.2 脚本不可用时的手动回滚对照

1. 按端口反查并停掉 3100 的 platform-core 进程；
2. 还原配置：`git checkout -- config/local.yaml`，确认 `engine.adapter: mock`、`baseUrl: http://127.0.0.1:3100/mock`；
3. 新开 PowerShell（不继承 test 注入变量），核查无残留：`Get-ChildItem Env: | Where-Object { $_.Name -like 'DSH*' }`；
4. 仓库根执行：
   ```powershell
   D:\DoubaoRepo\tools\node-v24.11.0-win-x64\node.exe packages/platform-core/dist/main.js
   ```
5. 校验：`Invoke-RestMethod http://127.0.0.1:3100/healthz` → `env=local`、`adapter=mock`。

## 4. 合规基线（改动前后对照）

### 4.1 `.gitignore` 相关规则（仓库根 `.gitignore`）

```
.env / .env.* / *.local.env / config/*.local.yaml / *.key / *.pem / *.p12 / secrets/ / **/secrets.yaml
_probe/ / .tmp-vitest/ / _inbox/ / .npm-cache/ / .tmp/ / .archive-store/
```

`git check-ignore` 实测：

| 路径 | 结论 | 命中规则 |
| --- | --- | --- |
| `config/test.local.yaml` | 忽略 | `config/*.local.yaml` |
| `config/local.local.yaml` | 忽略 | `config/*.local.yaml` |
| `config/prod.local.yaml` | 忽略 | `config/*.local.yaml` |
| `config/scheduler.local.env` | 忽略 | `*.local.env` |
| `.env` / `.env.local` / `secrets/foo.yaml` | 忽略 | `.env` / `.env.*` / `secrets/` |
| `config/local.yaml` | **已跟踪，不忽略** | — |
| `config/local.env` | **已跟踪，不忽略** | — |
| `config/base.yaml` / `test.yaml` / `prod.yaml` | 已跟踪，不忽略 | — |
| `config/secrets.yaml`（复数） | 忽略 | `**/secrets.yaml` |
| `config/secret.yaml`（单数） | 不在忽略规则内（注意命名差异） | — |

注意：`config/local.env` 已跟踪且不被忽略，当前仅含非敏感 `DSH__*` 参考值；后续凭据文件必须命名为 `*.local.env` 或放 `secrets/`。`delivery/` 快照目录未被忽略，其中的凭据残留随目录一起入库，需在交付前清理。

### 4.2 凭据 grep 基线（命令 + 结果原文归类）

扫描范围：仓库根；排除 `.git`、`node_modules`、`dist`、`vendor`、`packages/portal/librechat`（fork 测试夹具）。

**命令 A — 已跟踪文件搜测试 VM 口令字面量**（搜索词 `<VM口令-默认回退>`，下文命中行只记位置，不回显值）：
```
git grep -n -I '<VM口令-默认回退>' -- .   # 剔除 delivery/ 快照后命中：
```
- `prompts/Phase0-技术验证执行提示词.md:17`（提示词内写明测试 VM 账户/口令）
- `prompts/记忆与反思单插件-执行提示词.md:39`（同上）
- `scripts/fourlib/pg-e2e-vm.py:23` `VM_PASS = os.environ.get("VM_PASS", "<默认回退口令>")`
- `scripts/fourlib/pg-gateway-vm.py:23` 同上
- `scripts/fourlib/pg-migrate-vm.py:17` 同上
- `delivery/` 多份交付快照重复上述旧值。

**命令 B — 已跟踪文件搜调度器测试令牌字面量**（搜索词 `<调度器测试令牌-字面量>`，命中行只记位置，不回显值）：
```
git grep -n -I '<调度器测试令牌-字面量>' -- .   # 剔除 delivery/ 后命中：
```
- `docs/scheduler-phase1.md:39,45,51,239,242`（curl 示例 `X-Scheduler-Token` 头）
- `docs/scheduler-phase1-receipt.md:171`（同上）
- `scripts/k8s/warmpool_scheduler_probe.py:15`（注释默认值）、`:36` `SCHED_TOKEN = os.environ.get("SCHED_TOKEN", "<默认回退令牌>")`
- `delivery/` 快照重复。

**命令 C — 占位符**：
```
git grep -n -I 'REPLACE_WITH' -- .
```
- `config/test.yaml:53` `schedulerToken: "REPLACE_WITH_SCHEDULER_TOKEN"`
- `CodeReview-Phase1.md:159`、`CodeReview-Phase2.md:160`（评审记录，非配置值）；delivery 快照重复。

**命令 D — 工作树未跟踪脚本补充**：
- `scripts/k8s/scheduler_autoscale_verify.py:21` `TOKEN = os.environ.get("SCHED_TOKEN", "<默认回退令牌>")`（未跟踪）
- `scripts/audit/pg-audit-item10-vm.py:17` `VM_PASS = os.environ.get("VM_PASS", "<默认回退口令>")`（未跟踪）

**命令 E — 私钥 / AKIA / PG DSN 扫描**：
- 自有源码无 `BEGIN ... PRIVATE KEY`、无 `AKIA` 前缀；
- PG DSN 仅见 `docs/phase1-adapter-receipt.md:140`（测试 VM `postgres:<口令占位>@192.168.66.10:55432/dsh`，文档注明本地测试态）；`scripts/fourlib/*`、`scripts/audit/*` 中 DSN 由 f-string 按环境变量拼装，未内嵌口令；
- platform-core 源码内仅测试夹具值：`test-token` / `sim-token` / `test-access` / `test-secret-0123456789`（均在 `*.test.ts`）；
- `_probe/` 内有 MinIO AK/SK 硬编码探针（目录已被 gitignore 排除，不入库）。

**基线结论**：自有非测试代码中未发现生产级真实凭据；现存风险是测试 VM 口令 / 测试令牌作为环境变量默认回退散落在 `scripts/`、`docs/`、`prompts/`，以及 `delivery/` 快照重复。本次切换新增的 scheduler token 只允许进入未跟踪的 `*.local.env` 或 `.tmp/` 包装脚本，不得进入任何跟踪文件。

## 5. 本次勘察产物清单

| 文件 | 性质 |
| --- | --- |
| `docs/dsh-engine-switch-rollback-prep.md` | 本报告（新增） |
| `scripts/rollback-platform-core-to-mock.ps1` | 回滚脚本（新增，DryRun 已通过只读校验） |

未改：`config/*.yaml`、`config/*.env`、运行中进程、VM 与生产网段。预存在的未跟踪凭据文件 `config/scheduler.local.env` 与 `.tmp/start-platform-dsh.ps1` 非本次任务创建，仅作勘察记录。
