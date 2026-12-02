# 取证 A：`DSH_HOME` 内容 + 只读层可行性

- 源码根：`_probe/dsh-src-0.2.3-alpha.2/`（DSH 0.2.3-alpha.2）
- 取证方式：只读检索（`Select-String -Encoding UTF8` + Read），未修改任何文件
- 判定档位：成立 / 部分成立 / 不成立 / 未证实
- 路径简写：下文文件路径均相对源码根 `dsh-src-0.2.3-alpha.2/`

---

## 0. 根解析事实（所有结论的底座）

| 项 | 判定 | 证据（文件:行号 + 摘录 ≤1 行） | 一句话结论 |
|---|---|---|---|
| 单一 home 根 | 成立 | `packages/util/home-paths/src/index.ts:135` `export function resolveDshHome(configured?: string, env ...)`；`:18` `export const DSH_HOME_ENV = 'DSH_HOME'`；`:71` `return join(homedir(), DSH_HOME_DIR_NAME)` | 用户数据默认全部落在 `~/.dsh`，可被 `DSH_HOME` env 或显式 configured path 整体改写，优先级 configured > env > 默认。 |
| 独立的 agents 根 | 成立 | `packages/util/home-paths/src/index.ts:151` `resolveAgentsHome(...)`；`:27` `AGENTS_HOME_ENV = 'DSH_AGENTS_HOME'`；README `packages/util/home-paths/README.md:66` "The root is deliberately outside `$DSH_HOME`" | `~/.agents`（`DSH_AGENTS_HOME`）与 DSH_HOME 是两个独立根，`AGENTS.md`/部分 `skills` 不在 DSH_HOME 内。 |
| 分类目录（config/data/state/cache/backup） | 成立 | `packages/util/home-paths/src/index.ts:193` `export type DshHomeCategory = 'config' | 'data' | 'state' | 'cache' | 'backup'`；`:213` `join(resolveDshHome(dshHome), category, ...segments)` | 新路径按类别落 `<home>/<category>/...`；但既有顶层条目仍保留原位（见下）。 |

---

## 1. `DSH_HOME` 下实际路径清单（逐条）

### 1.1 顶层既有条目（conventional top-level，未迁入 category 目录）

| 路径 | 判定 | 证据（文件:行号 + 摘录） | 一句话结论 |
|---|---|---|---|
| `.env` | 成立（读，不被启动器写） | `packages/boot/app-boot/src/index.ts:232` `const homeEnv = resolve(home, '.env')`；`:127` `process.loadEnvFile(resolve(dir, '.env'))` | 仅启动时读取的环境层；app-boot 源码内对 home `.env` 无 `writeFile`（同文件 grep 无写操作）。 |
| `cordis.patch.yml`（home 级用户补丁） | 成立 | `apps/cli/src/profile-boot.ts:72` `return join(resolveDshHome(), PROFILE_PATCH_FILENAME)`；`packages/boot/app-boot/src/profile-context.ts:79` `loadOptionalPatches(binName, join(context.home, PROFILE_PATCH_FILENAME))` | home 级补丁文件，位于 home 根；PROFILE_PATCH_FILENAME=`cordis.patch.yml`（`packages/boot/app-boot/src/profile.ts:42`）。 |
| `AGENTS.md` | 部分成立（**不在 DSH_HOME**） | `packages/context/agent-instructions/src/config.ts:123` `agentsHome: resolveAgentsHome(config.agentsHome)`；`packages/util/home-paths/README.md:66` | 全局指令文件落在 `DSH_AGENTS_HOME`（`~/.agents`），不在 `$DSH_HOME` 下；设计稿若把它算进 DSH_HOME 是误置。 |
| `skills/`（home 内一份） | 成立 | `packages/skill/skill-filesystem/src/index.ts:264` `{ path: join(this.dshHome, 'skills'), source: 'user-dsh', ... }` | DSH_HOME 下确有 `skills/`；同时另有 `agentsHome/skills`（`:265`），两份技能根并存。 |
| `.credentials.yaml` | 成立 | `packages/credentials/credentials-local/src/index.ts:61` `export const CREDENTIALS_FILENAME = '.credentials.yaml'`；`:90` `join(resolveDshHome(config.dshHome), CREDENTIALS_FILENAME)` | 凭证文件名是 `.credentials.yaml`（隐藏文件），不是目录 `credentials-local`；`credentials-local` 是包名。 |
| `profiles/<name>/` | 成立 | `packages/boot/app-boot/src/profile.ts:171` `return join(home, PROFILES_DIR, name)`；`:39` `export const PROFILES_DIR = 'profiles'` | 每个 profile 是 home 下 `profiles/<name>/` 一个目录。 |
| `sessions/` | 成立 | `packages/bundle/base/cordis.patch.yml:145` `root: !!js dshHomePath('sessions')`（session-persistence-jsonl） | 会话 jsonl 物化根在 `$DSH_HOME/sessions/`。 |
| `cache/` | 成立 | `packages/util/home-paths/src/index.ts:171` `dshCachePath(...)`；`packages/attachment/attachment-local/src/index.ts:193` `this.cacheRoot = dshCachePath({ dshHome }, 'attachments')` | home 下存在 `cache/` 类别目录，附件请求图、技能缓存、dingtalk 发布缓存等都落其下。 |

### 1.2 其他已有条目（"Other existing entries"，尚无用户约定位置）

| 路径 | 判定 | 证据（文件:行号 + 摘录） | 一句话结论 |
|---|---|---|---|
| `storages/` | 成立 | `packages/bundle/base/cordis.patch.yml:186` `root: !!js dshHomePath('storages')`（storage-json）；`packages/storage/storage-json/src/index.ts:30` `root: string` | 通用 KV 存储根在 `$DSH_HOME/storages/`，由 storage-json 后端持有。 |
| `attachments/v1/` | 成立 | `packages/attachment/attachment-local/src/index.ts:192` `this.root = join(dshHome, 'attachments', 'v1')` | 持久化附件（图片字节）在 `attachments/v1/`；请求图缓存另在 `cache/attachments/`（`:193`）。 |
| `dsh-runtimes/` | 成立 | `packages/bundle/web-app/cordis.patch.yml:325` `root: !!js dshHomePath('dsh-runtimes', 'dsh-primary-runtime')` | 桌面离线运行时安装目录在 `dsh-runtimes/`（data 类，可能含用户增量）。 |
| `liveshare/` | 成立 | `packages/experimental/liveshare/src/host/share-host.ts:677-678` `join(dshHome, 'liveshare', 'owner-shares.json')`；`:184` `OWNER_CREDENTIAL_FILENAME`；`:187` `FORK_REGISTRY_FILENAME` | 共享状态与管理 token 在 `liveshare/`（`owner-shares.json`/`owner-credential.json`/`forks.json`/`owner-host.json`）。 |
| `.anonymous-user-id` | 成立 | `packages/identity/anonymous-user-id/src/index.ts:29` `ANONYMOUS_USER_ID_FILE_NAME = '.anonymous-user-id'`；`:69` `join(resolveDshHome(...), ANONYMOUS_USER_ID_FILE_NAME)` | 匿名身份文件在 home 根；首次使用时尽力写盘。 |
| `logs/` | 成立 | `apps/cli/src/startup-diagnostics.ts:58` `const logDir = join(context.home, 'logs')`；`:59` `startup-<ts>-<uuid>.log` | `logs/` 仅保存启动失败诊断报告；不是常规运行日志目录。 |
| `llm-deepseek/files-v3.json` | 成立 | `packages/llm/llm-deepseek/src/upload-index.ts:118` `join(resolveDshHome(), 'llm-deepseek', 'files-v3.json')` | 上传文件索引（派生索引，state 类）。 |
| `office-kit/outputs/` | 成立 | `packages/document/office-kit/src/index.ts:95` `outputDirectory: z.string()...default(dshHomePath('office-kit', 'outputs'))` | 文档转换留存输出在 `office-kit/outputs/`（按会话分子目录，到期清扫）。 |
| `speech-to-text/sensevoice/`（模型缓存） | 部分成立（路径可配，默认派生） | `packages/experimental/speech-to-text-sensevoice/src/runtime.ts:59` `modelRoot = config.modelDirectory ?? join(config.dataRoot, 'models', 'sensevoice-onnx')` | 本地语音模型目录属 cache；默认位置由 `dataRoot` 派生，源码内未直接拼 `$DSH_HOME` 常量目录名，note 归类为 cache。 |
| `settings.yaml`（遗留导入源） | 成立（一次性遗留） | `packages/settings/settings/src/index.ts:243` `const path = join(profile.home, 'settings.yaml')`；`:245-246` 改名 `.imported` | 仅旧版导入器读取，导入后改名；不是当前运行写入的常规条目。 |

### 1.3 profile 目录内部条目（`profiles/<name>/` 内，随 profile 走）

| 条目 | 判定 | 证据（文件:行号 + 摘录） | 一句话结论 |
|---|---|---|---|
| `package.json` | 成立 | `packages/boot/app-boot/src/profile.ts:203` `const manifestPath = join(dir, 'package.json')`；`:211` 写 manifest | profile 依赖清单，initProfile 创建。 |
| `cordis.patch.yml`（profile 级） | 成立 | `packages/boot/app-boot/src/profile.ts:213` `const patchPath = join(dir, PROFILE_PATCH_FILENAME)` | profile 自己的补丁层。 |
| `pnpm-workspace.yaml` | 成立 | `packages/boot/app-boot/src/profile.ts:215-216` `join(dir, 'pnpm-workspace.yaml')`；`:184-189` 模板 `nodeLinker: hoisted` | pnpm 工作区配置；**注意：源码注释 `:183` "pnpm ≥10 reads its settings from pnpm-workspace.yaml, not .npmrc"**。 |
| `node_modules/`（物理） | 成立（在 **profile 目录内**，不是 home 根） | `packages/boot/app-boot/src/profile.ts:261` `const modules = join(profile.dir, 'node_modules')`；`:484` `join(profile.dir, 'node_modules', name, 'package.json')`；`packages/boot/plugin-manager/src/operations.ts:501` `join(dir, 'node_modules', name)` | 物理 pnpm 安装树在 `<profile>/node_modules`；home 根下**没有** `$DSH_HOME/node_modules` 这棵物理树。 |
| `pnpm-lock.yaml` | 成立 | `packages/boot/plugin-manager/src/operations.ts:324` `['package.json', 'pnpm-lock.yaml']`；`:340` 回写恢复 | 锁文件随 profile 由 pnpm/plugin-manager 维护。 |
| `compatibility.json` | 成立 | `packages/boot/app-boot/src/profile-compatibility.ts:10` `PROFILE_COMPATIBILITY_FILENAME = 'compatibility.json'`；`:125` `join(profileDir, ...)` | 版本豁免清单，独立于 package.json。 |
| `.plugin-manager/`（`run.json`、`logs/`） | 成立 | `packages/boot/plugin-manager/src/operations.ts:215` `join(dir, '.plugin-manager', 'run.json')`；`:311-312` `join(dir, '.plugin-manager', 'logs')` | 插件安装运行记录与 pnpm 日志，profile 内隐藏目录。 |
| `.plugin-market/repositories/` | 成立 | `packages/boot/plugin-market/src/index.ts:142` `resolve(profile.dir, config.detailCacheDir ?? join('.plugin-market', 'repositories'))` | 市场部分克隆缓存，profile 内；可被 `detailCacheDir` 覆盖。 |
| `created-plugins/` | 成立 | `packages/extensions/creation-recommendations/src/index.ts:244` `join(this.ctx.profileContext.dir, 'created-plugins', id)` | 生成页面对应的本地插件副本，profile 内。 |
| `cordis.yml`（profile 根配置） | 成立 | `apps/cli/src/profile-boot.ts:86` `PROFILE_ROOT_FILENAME = 'cordis.yml'`；`:196`/`:229` `writeFileSync(join(profile.dir, PROFILE_ROOT_FILENAME), ...)` | `cordis.yml` 是 profile 目录内的空根条目列表；不是 home 根文件。 |
| `lock`（仅 desktop profile） | 成立 | `apps/desktop/src/paths.ts:20` `lock: join(dshHome, 'profiles', 'desktop', 'lock')` | 桌面 profile 专属锁文件，位于 `profiles/desktop/lock`。 |
| `.dsh-module-fallback/`（遗留投影，启动即清理） | 成立 | `packages/boot/app-boot/src/profile.ts:220` `LINK_PROJECTION_DIR = '.dsh-module-fallback'`；`:229-237` 启动时解除链接并删除 | 旧 link-backend 遗留目录，新版本启动清理，非长期条目。 |
| 会话子树内 `.segments/`、`sessions.sqlite`、`session.lock` | 成立 | `packages/session/session-persistence-sqlite/src/persistence.ts:38-40` `join(this.rootPath, '.segments')` / `sessions.sqlite`；`packages/session/src/lease.ts:40` `LEASE_FILENAME = 'session.lock'`，`:71` `join(dir, LEASE_FILENAME)` | 这些在 `sessions/` 会话目录内，不属于 home 根独立条目。 |

### 1.4 关于 `node_modules` 层级（设计稿可行性的关键点）

| 断言 | 判定 | 证据（文件:行号 + 摘录） | 一句话结论 |
|---|---|---|---|
| `node_modules` 在 `$DSH_HOME/profiles/<name>/node_modules` | 成立 | `packages/boot/app-boot/src/profile.ts:261` `join(profile.dir, 'node_modules')`；`operations.ts:501` 同上 | 物理插件树是 **per-profile** 的，不是 home 根共享一棵。 |
| 存在 `$DSH_HOME/profiles/node_modules` 物理目录 | 不成立（仅是解析拦截层，不落盘） | `packages/boot/app-boot/src/profile.ts:382` "Compute the runtime resolution **without writing module-resolution files**"；README `packages/boot/app-boot/README.md:142` "Runtime resolution creates no links; runtime resolution entries occupy their package names at `$DSH_HOME/profiles/node_modules`" | `profiles/node_modules` 是 resolver 的内存拦截位置；installation-scope 包指向安装锚点（shipped runtime），不在 home 树内。 |
| 插件树可整棵跨会话共享 | 部分成立 | `packages/boot/app-boot/README.md:144` "Links within the active profile directory, including pnpm store links, are not external roots... Resolution does not modify their `node_modules`; pnpm owns installed packages." | 共享只读插件树在原理上只覆盖 `<profile>/node_modules`；但它与 profile 清单/锁文件/豁免/市场缓存/生成插件同目录，且安装操作会回写该目录（见第 3 节）。 |

---

## 2. 插件安装形态与 profile 目录结构

| 断言 | 判定 | 证据（文件:行号 + 摘录） | 一句话结论 |
|---|---|---|---|
| 插件装在 `node_modules` | 成立 | `packages/boot/plugin-manager/src/operations.ts:501` `const packageDir = join(dir, 'node_modules', name)`；`:289` "Execute pnpm inside a profile" | 插件经 pnpm 装入当前 profile 的 `node_modules`。 |
| profile 含 `package.json` | 成立 | `profile.ts:203-211` | 有，initProfile 写入。 |
| profile 含 `pnpm-lock.yaml` | 成立 | `operations.ts:324` `savedFiles = ['package.json', 'pnpm-lock.yaml']` | 有，pnpm 生成/回写。 |
| profile 含 `node_modules` | 成立 | `profile.ts:261`、`operations.ts:501` | 有，pnpm hoisted 布局（`profile.ts:187` `nodeLinker: hoisted`）。 |
| profile 含 `.npmrc` | 不成立 | `profile.ts:183` "pnpm ≥10 reads its settings from pnpm-workspace.yaml, not .npmrc"；`operations.ts:643` 仅"读取 `.npmrc` chain"作为 pnpm 自身配置链，initProfile 不写 `.npmrc` | 配置文件是 `pnpm-workspace.yaml`，不是 `.npmrc`；源码未见 profile 内 `.npmrc` 落盘。 |
| profile 含 `pnpm-workspace.yaml` | 成立 | `profile.ts:215-216`；`packages/boot/plugin-manager/src/build-approval.ts:69`/`:95` 回写该文件 | 有，且插件构建审批结果也回写它。 |

---

## 3. 启动 / 运行写入行为（决定只读层能否成立）

| 写入项 | 判定 | 证据（文件:行号 + 摘录） | 一句话结论 |
|---|---|---|---|
| home 根锁文件（`.lock`） | 不成立（无 home 根锁文件） | 全仓源码未见 `join(home,'.lock')`；现存锁均在子目录：profile 清单锁 `packages/boot/plugin-manager/src/index.ts:1385` `withFileLock(join(this.profile.dir,'package.json'), ...)`；凭证文档锁 `credentials-local/src/index.ts:702`；compatibility 锁 `profile-compatibility.ts:126` | 没有挂在 home 根的全局 `.lock`；锁是随被保护文件走的文件级锁。 |
| pid 文件（`.pid`） | 不成立 | 源码中 `pid` 仅为进程内对象：`packages/terminal/src/terminal.ts:195` `get pid(): number { return this.handle.pid }`；未见 home 下 pid 落盘 | DSH 不向 home 写 pid 文件。 |
| `logs/` 写入 | 成立（仅启动失败时） | `startup-diagnostics.ts:58-62` `join(context.home,'logs')` + `writeFile(logPath, report, { flag:'wx', mode:0o600 })` | 仅启动审计失败时落一份诊断日志；正常启动不写 `logs/`。 |
| `storages/` 写入 | 成立 | `packages/storage/storage-json/src/index.ts:65` `await mkdir(this.root, { recursive: true, mode: 0o700 })`（首个 unit 打开时）；`:155`/`:355` 原子写记录 | KV 域记录在运行中持续写 `storages/`（workspace/schedule/投影缓存等）。 |
| 会话写入 | 成立 | `packages/session/src/index.ts:1451-1453` `ensureDurableDirectoryWin32(this.root)`/project/dir；`lease.ts:71` 会话目录内 `session.lock` | 会话物化、目录创建、会话锁都在 `sessions/` 下运行期写。 |
| `node_modules/.cache` | 未证实 | 源码 grep 未见 `node_modules/.cache` 目录创建；`operations.ts:294` "downloaded files can stay in the pnpm store" | 未发现 DSH 自身在 `node_modules/.cache` 写缓存；pnpm store 位置由 pnpm 自身决定，超出本次源码取证范围。 |
| `cordis.patch.yml` 回写 | 成立（profile 级可回写；home 级不由启动器自动回写） | `packages/boot/plugin-manager/src/patch.ts:76` `writeFileAtomic(filename, ...)`；`packages/settings/settings/src/index.ts:391` `configEditor.edit(...)`（落到 profile 补丁） | 插件管理/设置编辑器会回写 **profile 级**补丁与 manifest；home 级 `cordis.patch.yml` 仅被读取（`profile-context.ts:79`）。 |
| telemetry 落盘 | 不成立（不落 home） | `packages/telemetry/otel/src/transport.ts:48` `getSharedConfigurationFromEnvironment('LOGS')`，OTLP HTTP 导出；base patch `packages/bundle/base/cordis.patch.yml:226` OTLP URL env | 遥测走 HTTP 上报，不写 home 文件；本地唯一身份持久化是 `.anonymous-user-id`。 |
| `.anonymous-user-id` 写入 | 成立（尽力写，只读 home 可容忍） | `anonymous-user-id/src/index.ts:78-79` `mkdirSync`/`writeFileSync(file,...flag:'wx')`；`:81-95` 写失败后降级内存 id，注释 "read-only home" | 首次启动写匿名 id；home 不可写时不阻断运行（最佳努力）。 |
| 附件目录写入 | 成立 | `packages/attachment/attachment-local/src/store.ts:155` `ensureDurableDirectory(home, ...)`；`index.ts:192` `attachments/v1` | 保存图片时创建并写附件树。 |
| office-kit 输出写入 | 成立 | `packages/document/office-kit/src/outputs.ts:41` `mkdir(directory, ...)`；`:107-109` 按 owner/uuid 落文件 | 转换输出在 `office-kit/outputs/` 运行期写，到期清扫。 |
| 上传索引写入 | 成立 | `llm-deepseek/src/upload-index.ts:118` 默认路径；上传时更新 `files-v3.json` | 文件上传后写派生索引。 |
| 可配置项（路径可改） | 部分成立 | 凭证：`credentials-local/src/index.ts:66-68` `path?`/`dshHome?`；会话：base patch `:145` `root`；storage-json：`storage-json/src/index.ts:30,35` `root`；sqlite：`storage-sqlite/src/index.ts:34,46` `path`；query-sqlite：`session-query-sqlite/src/index.ts:98,207-208` `path`/`openAt`；附件：`attachment-local/src/index.ts:191` `dshHome`；office-kit：`index.ts:95` `outputDirectory`；市场缓存：`plugin-market/src/index.ts:142` `detailCacheDir` | 多数数据根可由插件 config 覆盖（通过 bundle/profile patch 或 `--patch` overlay 下发）；但 home 根本身只有 `DSH_HOME` 一个 env 开关。 |

---

## 4. 是否存在"只读 home"既有支持

| 断言 | 判定 | 证据 | 一句话结论 |
|---|---|---|---|
| 存在 `readonly` / `noWrite` / `--readonly` / env 只读开关 | 不成立 | cmdline 与 CLI 源码（`packages/boot/cmdline/src/index.ts`、`apps/cli/src/args.ts:146` `parseDshArgs`）grep `readonly|readOnly|noWrite|writeHome|homeWritable` 命中的全是 TS `readonly` 修饰符，无文件系统只读模式标志；docs/notes 亦无 read-only home 模式条目 | DSH 无原生"只读 home"支持；唯一对只读 home 显式容错的是匿名 id 写盘（`anonymous-user-id/src/index.ts:81-95`）。 |

---

## 5. `storages/` 是什么 / 归属

| 断言 | 判定 | 证据 | 一句话结论 |
|---|---|---|---|
| `storages/` 是通用 KV 根 | 成立 | `packages/storage/storage-json/src/index.ts:18` "Registers as backend `json` on the storage hub"；`:51` `open(descriptor)` 按 unit 开 KV | 它是 storage hub 的 json 后端文件根，按 unit/table/record 存 JSON。 |
| 谁在用 | 成立 | base patch `:180-191` `storage` → `storage-json`(root `storages`) → `storage-domain`(backend json)；note `.agents/notes/proposed/architecture/2026-11-04-dsh-home-path-categories.md:52` "Workspace, schedule, and other domain records; its `session_projcache` unit is a rebuildable cache" | 承载 workspace、schedule 等域记录；其中 `session_projcache` 单元是可重建缓存，但与其他持久记录共用同一个 `storages/` 根。 |
| 属于"会话数据"还是"插件运行态" | 部分成立 | note `:52` 归类 `data`；存储内容是域记录（用户工作/调度等）+ 一个可重建投影缓存单元 | 主体是持久域记录（data），不是纯会话日志，也不是插件安装态；缓存单元混入同一根。 |
| storage-sqlite 落盘位置 | 部分成立 | `packages/storage/storage-sqlite/src/index.ts:34` `path: string`（required）；`schema.ts:44` `open(path,'wx',0o600)`； shipped bundle patch 中**未挂载** storage-sqlite（grep `storage-sqlite` 无 yml 命中） | sqlite 后端路径由 config `path` 决定；base 包默认不启用，base 内 session-query-sqlite 默认 `:memory:`（`base/cordis.patch.yml:164`）。 |

---

## 6. "`DSH_HOME` 只剩三样——插件树 / credentials / 日志与临时文件" 准不准

**判定：不成立。** 实际超出"三样"的顶层条目（每条附出处）：

| # | 超出条目 | 证据 |
|---|---|---|
| 1 | `sessions/`（会话 jsonl 物化根，持久用户工作） | `packages/bundle/base/cordis.patch.yml:145` |
| 2 | `storages/`（KV 域记录根） | `packages/bundle/base/cordis.patch.yml:186` |
| 3 | `attachments/v1/`（持久附件字节） | `packages/attachment/attachment-local/src/index.ts:192` |
| 4 | `dsh-runtimes/`（离线运行时安装目录） | `packages/bundle/web-app/cordis.patch.yml:325` |
| 5 | `liveshare/`（共享状态 + 管理 token） | `packages/experimental/liveshare/src/host/share-host.ts:678` |
| 6 | `.anonymous-user-id`（匿名身份持久文件） | `packages/identity/anonymous-user-id/src/index.ts:29,69` |
| 7 | `llm-deepseek/files-v3.json`（上传索引） | `packages/llm/llm-deepseek/src/upload-index.ts:118` |
| 8 | `office-kit/outputs/`（留存转换输出） | `packages/document/office-kit/src/index.ts:95` |
| 9 | `cache/`（附件请求图/技能/发布缓存等） | `packages/attachment/attachment-local/src/index.ts:193`；`packages/connector/upstream-skills/src/index.ts:129`；`packages/connector/dingtalk/src/release.ts:128-129` |
| 10 | `skills/`（home 内技能根） | `packages/skill/skill-filesystem/src/index.ts:264` |
| 11 | `.env`（环境层配置） | `packages/boot/app-boot/src/index.ts:232` |
| 12 | `cordis.patch.yml`（home 级配置补丁） | `apps/cli/src/profile-boot.ts:72` |
| 13 | `profiles/<name>/` 整棵（清单/锁/豁免/市场缓存/生成插件/补丁） | `packages/boot/app-boot/src/profile.ts:171`；见 1.3 表 |
| 14 | 遗留 `settings.yaml`（一次性导入） | `packages/settings/settings/src/index.ts:243` |

补充：凭证形态是**隐藏文件** `.credentials.yaml`（`credentials-local/src/index.ts:61`），不是名为 `credentials-local` 的目录；日志只有启动失败诊断（`startup-diagnostics.ts:58`），并非常驻日志目录。

---

## 7. 只读层 + 临时层隔离：技术上靠什么、能否分根

| 断言 | 判定 | 证据 | 一句话结论 |
|---|---|---|---|
| DSH 支持把各类路径分别指到不同根 | 部分成立 | 唯一整体根开关：`DSH_HOME`（`home-paths/src/index.ts:18,135-137`）；agents 根：`DSH_AGENTS_HOME`（`:27,151`）；子路径仅插件 config 可覆盖：凭证 `path/dshHome`、会话 `root`、storage-json `root`、sqlite/query-sqlite `path`、附件 `dshHome`、office-kit `outputDirectory`、市场 `detailCacheDir` | 可逐插件在 patch/overlay 里把子路径指到别的目录；但没有官方"把 node_modules 单独挂只读层、其余指 emptyDir"的分根机制。 |
| 能否只把 `node_modules` 放只读层、其余指 emptyDir | 未证实（需自行 patch / 外部挂载） | 物理 `node_modules` 与 `package.json`/`pnpm-lock.yaml`/`compatibility.json`/`.plugin-manager/`/`.plugin-market/`/`created-plugins/`/`cordis.patch.yml` 同在 `<profile>/` 内（1.3 表）；`profiles/node_modules` 仅为内存拦截层（`profile.ts:382`；README `:142`）；无只读 home 模式（第 4 节） | 源码未见原生分层挂载支持；要做只读插件树 + emptyDir 其余，需在部署层（只读卷/符号链接/补丁覆盖各 `root`/`path` config）自行实现。 |
| 只读层装"引擎版本" | 部分成立 | 引擎/运行时安装来自安装锚点 `INSTALL_ANCHOR`（`apps/cli/src/profile-boot.ts:76`）；installation-scope 包解析自安装锚点而非 home（`profile.ts:392-412`） | 引擎本体随安装包分发，不在 `$DSH_HOME` 插件树内；home 内的 `dsh-runtimes/` 是桌面离线运行时副本（可写增量）。 |
| "不需要 per-user PVC" 仅凭源码可判定 | 未证实 | 源码只定义单 home 根与各插件 config 路径；是否需要持久卷取决于部署时哪些条目要跨会话保留（sessions/storages/attachments/credentials/profiles 等均为持久 data 类，见 note `:39-59`） | 源码层面：`sessions/`、`storages/`、`attachments/v1/`、`.credentials.yaml`、`profiles/` 均为持久记录，丢弃即丢用户工作/登录/已装软件；"两层足够、无需 PVC"是部署取舍，源码未给出该结论。 |

---

## 被推翻的断言候选（原文说法 → 实际 → 出处）

1. **"DSH 的 DSH_HOME 里只剩三样——插件树、credentials-local、日志与临时文件"** → 实际 home 下至少 14 类顶层条目（sessions、storages、attachments/v1、dsh-runtimes、liveshare、.anonymous-user-id、llm-deepseek 索引、office-kit/outputs、cache、skills、.env、cordis.patch.yml、profiles 整树、遗留 settings.yaml）→ `packages/bundle/base/cordis.patch.yml:145,186`；`attachment-local/src/index.ts:192`；`web-app/cordis.patch.yml:325`；`share-host.ts:678`；`anonymous-user-id/src/index.ts:29`；`upload-index.ts:118`；`office-kit/src/index.ts:95`；`skill-filesystem/src/index.ts:264`；`app-boot/src/index.ts:232`；`profile-boot.ts:72`；`profile.ts:171`；`settings/src/index.ts:243`。

2. **"插件树在 `$DSH_HOME/node_modules`（home 根共享一棵）"** → 物理 pnpm 树在 `$DSH_HOME/profiles/<name>/node_modules`（per-profile）；`profiles/node_modules` 只是 resolver 内存拦截层，不落盘、不建链接 → `profile.ts:261,382,484`；`operations.ts:501`；`app-boot/README.md:142`。

3. **"credentials-local 是一个目录"** → 凭证是隐藏文件 `.credentials.yaml`；`credentials-local` 是提供方包名；文件路径可被 config `path`/`dshHome` 覆盖 → `credentials-local/src/index.ts:61,66-68,90`。

4. **"日志与临时文件"可概括全部 state/cache 残留** → 实际持久 data 条目远不止日志：会话、KV 域记录、附件字节、离线运行时、共享 token、上传索引、转换留存输出都在 home 内，丢弃即丢用户工作/登录/已装软件 → note `2026-11-04-dsh-home-path-categories.md:39-59`；`base/cordis.patch.yml:145,186`。

5. **"只读层 + emptyDir 两层就够，DSH 原生支持把插件树单独挂只读"** → 源码无 readonly/noWrite/`--readonly` 开关；除整体 `DSH_HOME` 外，各子路径只能通过插件 config（`root`/`path`/`outputDirectory`/`dshHome`/`detailCacheDir`）在 patch 层覆盖；`node_modules` 与清单/锁/豁免/市场缓存/生成插件同处 profile 目录 → cmdline/CLI 源码无只读标志；`profile.ts:203,213,215,261`；`profile-compatibility.ts:10`；`plugin-market/src/index.ts:142`；`creation-recommendations/src/index.ts:244`。

6. **"启动会往 home 写锁文件 / pid / 遥测落盘"（隐含只读层障碍）** → 无 home 根 `.lock`、无 pid 文件、遥测走 OTLP HTTP 不落 home；现存锁均为子目录文件级锁；唯一启动即写的身份文件 `.anonymous-user-id` 在只读 home 下可降级内存、不阻断 → `plugin-manager/src/index.ts:1385`；`terminal.ts:195`；`otel/src/transport.ts:48`；`anonymous-user-id/src/index.ts:81-95`。

---

## 未证实 / 卡点说明

- pnpm store（全局/虚拟 store）物理位置与是否落在 profile 内：由 pnpm 自身决定，DSH 源码仅注释 "downloaded files can stay in the pnpm store"（`operations.ts:294`），本次未取证 pnpm 配置解析。
- `speech-to-text/sensevoice/` 默认 `dataRoot` 的最终 home 相对位置：源码经 `config.dataRoot` 派生（`runtime.ts:59`），未在本次 bundle patch 中追到默认 `dataRoot` 取值。
- storage-sqlite 后端未在 shipped bundle 挂载（grep 无 yml 命中）；若某 profile/overlay 启用，其 db 路径完全由该层 `path` config 决定。
