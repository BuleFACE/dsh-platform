# dsh-mnemon 记忆出入口契约核查报告（0.5.52 / DSH 0.2.1-rc.3）

- 核查对象：`dsh-mnemon@0.5.52`（npm latest，发布时间 2026-11-22T04:11:58Z）及其 provider/source/strategy 子包
- 核查目的：把「记忆唯一出入口 = dsh-mnemon」从口号落成可调用的契约事实，回答 Q1–Q12
- 核查边界：只做核查与取证；未改 dsh-mnemon 源码，未写插件代码，未连接生产网 `192.168.11.x`，未改动 VM 既有 Deployment/Pod/PVC/命名空间
- 证据根目录：`D:\DoubaoRepo\DSHAgent\_probe\plugin\mnemon\`
- 证据标记：【已实测，证据 文件:行】／【源码依据，解包路径:行】／【推断待验证，验证命令：…】

---

## 0. 结论摘要（先读）

| # | 命题 | 结论 |
|---|---|---|
| Q1 | tgz 获取与离线整包 | npmmirror 可取；主包 547.1 kB / 77 文件；依赖树 34 个包、23 MB，纯 JS，无原生二进制、无 install/postinstall 脚本；**整包离线安装尚未在断网容器内复跑**（待验证） |
| Q2 | rc.3 + Node 24 实际安装激活 | **安装成功、bundle 成功组合进 headless profile，无引擎不兼容告警**；引擎区间实测通过 |
| Q3 | 同进程插件暴露面 | Cordis 仅暴露服务 `mnemonMemory`，且只有 `installContributions` 一个方法；**不存在 `memory.add` / `memory.search` 服务方法**。写入/检索只走 Agent 工具（`mnemon_remember` / `mnemon_recall`）或 DSH 内部 RPC 通道，不是独立 HTTP REST |
| Q4 | 四级作用域 | dsh-mnemon 原生作用域为 `{storage, workspaceId, sessionId, agentId}`；**`platform / user / project / assistant` 四级不是原生枚举**，需适配层把四级作用域映射到 Memory Space（memoryBodyId）+ scope 字段 |
| Q5 | label / confidence / 长度 | 写入请求**无 `label`、无 `confidence`、无自由 metadata 字段**；仅 `category / importance / tags / entities / source`。检索侧 Insight 可有 `confidence?: string`；检索不能按 metadata/tag 过滤 |
| Q6 | 容量报错来源 | `would exceed … runtime memory capacity` 来自 **runtime 本地文件记忆**（MEMORY.md/USER.md），错误码 `runtime-capacity`；默认阈值 memory 10240 B、user 4096 B，上限 1 MiB；**不是 mem0 空间容量** |
| Q7 | 去重/合并/冲突/审计 | Native CLI 默认做重复/冲突检测（`--no-diff` 关闭）；mem0 去重在服务端；**写入不带操作者（actor）身份字段**；检索回传带来源/时间/分数等 provenance |
| Q8 | 限流/幂等/错误码 | 插件内**无 rate limit、无幂等键**；并发靠文件锁；错误码清单见 §9；HTTP 错误带 `status` 属性 |
| Q9 | mem0 provider 配置 | 配置项 endpoint/apiKey/mode/userId/agentId/rerank；**provider 自己把 connection 里的 userId/agentId 写进 mem0 请求体**（默认 `dsh-user`/`dsh`）；这正是适配层必须收口、禁止业务插件自行拼接标识的点 |
| Q10 | 实测 add→search | Native provider 适配器 + x64 CLI 实测跑通：3 条写入落库、关键词检索命中；完整 DSH host/Agent 工具链路未在 headless 起 LLM 引导，差异见 §11 |
| Q11 | Node 22 | Node v22.23.5 下安装 34 包成功，主包与两个 provider 模块 import 成功；完整 cordis 激活未在 22 下引导 |
| Q12 | 契约映射 | 固定契约 `{scope, content, label, confidence}` / `{scope, query, top_k}` 到实际 API 的逐字段映射见 §13；缺口标注「适配层补」或「dsh-mnemon 侧待办（本轮不改源码）」 |

**一句话裁决**：dsh-mnemon 可以作为记忆收口点，但**它对外没有开放可编程的 add/search 服务方法**；一期必须由我们的适配器在「工具调用 / RPC」之下封装一层按四级作用域寻址的记忆接口，`label / confidence / 操作者审计` 目前都要适配层落 metadata 或外挂记录，不能指望插件原生透传。

---

## 1. 环境与版本基线

| 项 | 实测值 | 证据 |
|---|---|---|
| 测试 VM | 192.168.66.10，Debian 13 x86_64，docker + k3s | 【已实测，`01-vm-env.txt`】 |
| DSH 镜像 | `192.168.66.10:30002/myapps/deepseek-harness:devtools-min-0.2.1-rc.3` | 【已实测，`01-vm-env.txt`】 |
| 镜像内 dsh | `0.2.1-rc.3`，CLI `/usr/local/bin/dsh` | 【已实测，`04-inspect-image.txt`】 |
| 镜像内 Node | `v24.22.1`，npm `11.19.1`，pnpm `12.15.0` | 【已实测，`11b-q2-install.txt` 版本块】 |
| VM 宿主 Node | `v20.19.2`，npm `9.2.0` | 【已实测，`01-vm-env.txt`】 |
| Node 22 镜像 | `docker.m.daocloud.io/library/node:22-alpine`，`v22.23.5`，npm `10.9.9` | 【已实测，`21-node22.txt:1-4`】 |
| 注册表 | 容器内 npmmirror 200；公网 npmjs 可达；本机 verdaccio `192.168.66.10:30073` 从容器内不可达 | 【已实测，`05-entrypoint.txt`】 |

---

## 2. Q1 获取与离线

### 2.1 包元数据

| 字段 | 值 | 证据 |
|---|---|---|
| name / version | `dsh-mnemon` / `0.5.52` | 【源码依据，`02-main-package.json:2-3`】 |
| type / main | `module` / `lib/index.js` | 【源码依据，`02-main-package.json:54-55`】 |
| license | MIT | 【源码依据，`02-main-package.json:45`】 |
| dsh.bundle.patch | `./cordis.patch.yml` | 【源码依据，`02-main-package.json:118-120`；`02-cordis.patch.yml:1-96`】 |
| tgz | `https://registry.npmmirror.com/dsh-mnemon/-/dsh-mnemon-0.5.52.tgz` | 【源码依据，`02-metadata-0.5.52.json:55`】 |
| tgz 体积 | 547 076 B（547.1 kB）；解包 2 460 751 B（2.5 MB）；77 文件 | 【已实测，`02-fetch.log:99-107`】 |
| shasum | `bd33740d8db6cc221c53047dd1811c3adcf469ac` | 【源码依据，`02-metadata-0.5.52.json:54`】 |

### 2.2 依赖树（standalone `npm install --omit=dev` 实测）

- 直接依赖 **23 个**：5 个基础库（`zod@^4.4.3`、`yaml@^2.9.0`、`fflate@^0.8.3`、`@deepseek-ai/cosmokit@^1.8.5`、`@deepseek-ai/schemastery@^3.18.4`）+ 9 个 provider + 4 个 source + 5 个 strategy（`auto-capture@0.5.6`、`default-three-tier@0.5.16`、`general@0.5.4`、`light-context@0.5.7`、`scoped@0.5.6`）。【已实测，`22-offline-audit.txt:13-36`；`02-fetch.log:217-297`】
- 安装结果：**34 个包**，`node_modules` 23 MB，89 个二级目录。【已实测，`02-fetch.log:213,297`；`22-offline-audit.txt:48-51`】
- Provider 子包：`mem0@0.5.6`、`mnemon-native@0.5.12`、`honcho@0.5.6`、`openviking@0.5.12`、`hindsight@0.5.8`、`holographic@0.5.9`、`retaindb@0.5.8`、`byterover@0.5.9`、`supermemory@0.5.7`。【已实测，`02-fetch.log:234-260`】
- Source 子包：`memory-spaces@0.5.33`、`runtime@0.5.24`、`documents@0.6.5`、`skills@0.5.17`。【已实测，`02-fetch.log:261-280`】

### 2.3 离线可装性审计

| 检查项 | 结果 | 证据 |
|---|---|---|
| 原生二进制（`.node` / `.gyp`） | 无 | 【已实测，`22-offline-audit.txt`「native binaries」】 |
| install / postinstall / preinstall 脚本 | 无 | 【已实测，`23-postinstall-audit.txt`：`scripts: []`】 |
| 包内 optionalDependencies（平台二进制） | 无 | 【已实测，`23-postinstall-audit.txt`：`optional: []`】 |
| standalone 安装时 UNMET OPTIONAL | `@deepseek-ai/cordis-plugin-include`、`@deepseek-ai/cordis-plugin-loader`、`@deepseek-ai/dsh-app-boot`——三者由 DSH 宿主提供，不作为 npm 依赖落地 | 【已实测，`02-fetch.log:220-221,225`】 |
| 平台 CLI（mnemon-native 后端） | **不在本插件 npm 依赖内**，是独立全局工具 `@mnemon-dev/mnemon`；x64 包另取 | 【源码依据，`dsh-mnemon-provider-mnemon-native/lib/index.js:485`；`18-cli-help.txt`】 |

**结论**：依赖树为纯 JS，具备整包离线 vendoring 的条件；离线产物可用两种方式：① 把 34 个 tgz 缓存到本地 registry/`npm cache`；② 直接快照 `node_modules`。【推断待验证，验证命令：在断网容器内 `npm install --offline --cache <vendored-cache> dsh-mnemon@0.5.52`，核对 34 包全部落地】

> 备注：Q1 任务书提到「含各 provider/source 子包」——子包已随主包 dependencies 全量进入依赖树（见上），无需单独声明。

---

## 3. Q2 兼容实测（0.2.1-rc.3 + Node 24.22.1）

### 3.1 引擎声明（包内事实）

| 字段 | 声明 | 证据 |
|---|---|---|
| `engines.node` | `>=20` | 【源码依据，`02-main-package.json:51`】 |
| `engines.dsh` | `>=0.2.0-rc.2 <0.2.1-0 \|\| >=0.2.1-rc.1 <0.3.0-0` | 【源码依据，`02-main-package.json:52`；`02-metadata-0.5.52.json:9-11`】 |
| peerDependencies | `react@^18.2.0`、`react-dom@^18.2.0`、`@deepseek-ai/cordis@^4.0.4`、`@deepseek-ai/dsh-app-boot`（optional）、`@deepseek-ai/dsh-typert-protocol` | 【源码依据，`02-main-package.json:185-190,267-269`】 |

> 注意：任务书转述的 `dsh >=0.2.1-rc.1 <0.3.0-0` 只是第二段；实际第一段还覆盖 `0.2.0-rc.2` 系列。0.2.1-rc.3 命中第二段。

### 3.2 实测过程与结果

临时容器（`--entrypoint sh`，`DSH_HOME=/tmp/dsh-home`，注册表 npmmirror）执行：

```
dsh plugin --profile headless add dsh-mnemon@0.5.52
dsh --profile headless --dump-config
```

| 检查点 | 结果 | 证据 |
|---|---|---|
| pnpm add 退出码 | `INSTALL_EXIT=0`，`Packages: +25`（profile 视图）/ standalone 34 包 | 【已实测，`11b-q2-install.txt`「install plugin」段】 |
| 安装清单 | profile `package.json` dependencies: `dsh-mnemon: 0.5.52`；bundles 含 `dsh-mnemon` | 【已实测，`11b-q2-install.txt`「profile package.json」】 |
| 安装后清单 | `dsh-mnemon 0.5.52`，engines 与包内一致 | 【已实测，`11b-q2-install.txt`「installed dsh-mnemon manifest」】 |
| dump-config 退出码 | `DUMP_EXIT=0` | 【已实测，`11b-q2-install.txt`「dump-config」段】 |
| bundle 组合 | `mnemon-bundle` 及子条目（runtime/documents/memory-spaces/skills + 5 strategy + 9 provider 引用）全部进入组合树（配置行 383–458） | 【已实测，`11b-q2-install.txt:383-458`】 |
| 不兼容/引擎告警 | 无 `incompatible` / `engine` / `reject` 告警；仅有 pnpm peer dependency 提示 | 【已实测，`11b-q2-install.txt`「warnings/errors」段】 |

### 3.3 激活深度与边界（如实标注）

- 已验证：包安装、bundle patch 组合进 headless profile、配置树可被 `--dump-config` 完整解析。
- **未验证**：cordis `apply(ctx)` 在真实宿主进程内的完整启动（headless 起 Agent 需要 LLM 凭证，本轮未配置）。`dump-config` 只证明配置层组合成功，不等同于运行时服务全部就绪。【推断待验证，验证命令：配置可用 LLM 后 `dsh headless "<探针任务>"`，观察 `mnemonMemory` 服务与 `mnemon_remember/recall` 工具注册日志】
- README 兼容性陈述：支持已发布 DSH `0.2.2-rc.1`、`0.2.1` RC 系列、`0.2.0-rc.2`；RC1 宿主要求 Node `>=24.9.0`；README 另建议 Node 22.19+。【源码依据，`src/extract/dsh-mnemon/README.zh-CN.md:98,115`】
- 版本边界：本轮未构造低于区间的 DSH 版本做失败对照；未出现「必须降级/升级」的实测报错。【推断待验证，验证命令：在 `0.2.0-rc.1` 容器内重复 §3.2 安装步骤，记录 engines 报错原文】

---

## 4. Q3 暴露面（同进程插件能拿到什么）

### 4.1 Cordis 服务注册

| 项 | 值 | 证据 |
|---|---|---|
| `provide` | `["mnemonMemory"]` | 【源码依据，`src/extract/dsh-mnemon/lib/index.js:19929`】 |
| `inject` | `["tools","settings","commands","agents","subagents"]` | 【源码依据，`src/extract/dsh-mnemon/lib/index.js:19930-19936`】 |
| 服务方法 | 仅 `installContributions(contribution)`，服务对象被 `Object.freeze` | 【源码依据，`src/extract/dsh-mnemon/lib/runtime-BKliBkAc.js:1284-1292`；`src/extract/dsh-mnemon/lib/types/src/sdk/service.d.ts:13-17`】 |
| `memory.add` / `memory.search` | **不存在**于服务面 | 【源码依据，同上；全量检索未发现服务级 add/search 方法】 |

### 4.2 实际可用的三条通路

| 通路 | 入口 | 面向谁 | 证据 |
|---|---|---|---|
| Agent 工具 | `mnemon_remember`（写）、`mnemon_recall`（读）、`mnemon_memory_bodies`、`mnemon_related`、`mnemon_status`、`mnemon_link`、`mnemon_forget`、`mnemon_memory_body_create/update/merge`、`mnemon_runtime_memory`、`mnemon_document_search/create/manage`、`mnemon_view_action` | 模型在 Agent 回合内调用 | 【源码依据，`src/extract/dsh-mnemon/lib/index.js:41-142`】 |
| 内部 RPC 通道 | READ / WRITE / ACTIVATION / PACK / SYNC / REVIEW / VIEW 通道，跑在 DSH `connection` 之上 | Web 客户端 ↔ 宿主 | 【源码依据，`src/extract/dsh-mnemon/lib/index.js:17588-17700`；`20075-20077`】 |
| 扩展 SDK | `dsh-mnemon/extension-sdk`：`installMemory`、策略/Source/视图扩展注册 | 其他 dsh-mnemon 子插件注册贡献，**不能直接读写记忆** | 【源码依据，`src/extract/dsh-mnemon/lib/extension-sdk.js:131`】 |

> `webServer` 注入仅用于版本更新管理与连接 RPC，**插件没有自挂独立记忆 HTTP REST 路由**。【源码依据，`index.js:20075-20084`】

### 4.3 另一个 DSH 插件在 `apply(ctx)` 里能写的合法代码（实测可行面）

```ts
// 第三方插件（ Cordis apply ）能拿到的 mnemonMemory 服务，只有贡献注册能力
import type { Context } from "@deepseek-ai/cordis";

export const inject = ["mnemonMemory"];

export function apply(ctx: Context) {
  const memory = ctx.get("mnemonMemory");
  // 唯一公开方法：注册 Source/Strategy/视图扩展贡献
  memory.installContributions([
    /* 见 dsh-mnemon/extension-sdk 的 defineMemorySource / defineMemoryStrategy 产物 */
  ]);

  // ❌ 以下方法在服务对象上不存在，编译/运行期都不可用：
  // memory.add(...)
  // memory.search(...)
  // memory.remember(...)
  // memory.recall(...)
}
```

【源码依据，`sdk/service.d.ts:13-17`；`runtime-BKliBkAc.js:1288-1292`】

**结论**：业务插件（self-iteration / prestep）**不能**通过 Cordis 服务句柄直接写/读记忆；一期适配器要么走宿主工具注册机制代调 `mnemon_remember/recall`，要么在引擎适配器侧直连 provider 收口层（见 §13）。工具调用依赖存活 Agent 上下文：`requireAgent` 在 `exec.agent` 为空时抛错「Mnemon semantic operations require a live DSH agent」，recall 工具 execute 内即调用。【源码依据，`index.js:17634-17637`（requireAgent）、`index.js:17937-17942`（recall 工具）；推断待验证：后台任务代调工具的宿主支持方式】

---

## 5. Q4 作用域语义与四级作用域缺口

### 5.1 原生作用域结构

```ts
interface MemoryOperationScope {
  storage: "global" | "workspace" | "custom" | "workspaces";
  workspaceId?: string;
  sessionId?: string;
  agentId?: string;
}
```

【源码依据，`src/extract/dsh-mnemon/lib/types/src/core/contracts/index.d.ts:7-12`】

| 配置层 | 取值 | 证据 |
|---|---|---|
| `storageScope` | `global \| workspace \| custom \| workspaces` | 【源码依据，`host/protocol/config.d.ts:4,91`】 |
| `runtimeUserScope` / `documentsScope` / `memorySpacesScope` | `storage \| global` | 【源码依据，`host/protocol/config.d.ts:92-94`】 |
| 写入请求携带的作用域 | `memoryBodyId?: string`（Memory Space 标识），**不携带 scope 对象** | 【源码依据，`source-memory-spaces/lib/contracts.d.ts:258-266`】 |

### 5.2 四级作用域映射表（本项目平台/user/project/assistant → dsh-mnemon）

| 本项目作用域 | dsh-mnemon 原生落点 | 映射方式 | 缺口与责任 |
|---|---|---|---|
| `platform`（平台级共享） | `storage: "global"` + 专属 Memory Space（`memoryBodyId`） | 适配层预置平台 Space，写入指定 `memoryBodyId` | 原生无 `platform` 枚举；靠 Space 命名 + global storage 表达。**适配层补** |
| `user`（用户级） | `storage: "workspace"` + `workspaceId`（或 `sessionId`）+ 用户专属 Space | 适配层按用户解析 Space 与 `workspaceId` | 原生 `workspaceId/sessionId` 是自由字符串，不做用户隔离校验；**隔离约束由适配层保证** |
| `project`（项目级） | `storage: "workspace"` + `workspaceId` + 项目专属 Space | 适配层按项目解析 Space | 同上；project 与 user 共用 workspace 槽位，**需靠 Space 维度区分** |
| `assistant`（助手/Agent 级） | `agentId` + 助手专属 Space | 适配层写 `agentId` 并绑定 Space | 原生 `agentId` 存在于 scope，但 mem0 provider 的 agentId 来自 Space 连接配置而非运行时 scope（见 §10） |

### 5.3 关键事实

- Memory Space（`memoryBodyId`）是**持久化隔离的主边界**；`workspaceId/sessionId/agentId` 是视图/操作层标签，provider 侧是否落库取决于 provider 实现。【源码依据，`contracts.d.ts:195-200,258-266`；mem0 provider §10】
- 四级作用域 **不能**只靠传一个 `scope` 对象让 dsh-mnemon 自动路由；Space 选择必须在上游（适配器）完成。【推断待验证：strategy-scoped 扩展可按 sourceKeys/writableSourceKeys 收窄可写 Source，但仍是 Space 级选择（`dsh-mnemon-strategy-scoped/lib/index.js:32-50`）】

---

## 6. Q5 字段：label / confidence / metadata / 长度上限

### 6.1 写入请求 `RememberRequest`（provider 收到的实际结构）

| 字段 | 类型 | 说明 | 证据 |
|---|---|---|---|
| `content` | `string` | 记忆正文 | 【源码依据，`contracts.d.ts:259`】 |
| `category?` | `preference \| decision \| fact \| insight \| context \| general` | 分类枚举 | 【源码依据，`contracts.d.ts:213-214,260`】 |
| `importance?` | `number` | 重要性（native CLI 1–5） | 【源码依据，`contracts.d.ts:261`；`18-cli-help.txt` remember `--imp`】 |
| `tags?` | `string[]` | 标签数组 | 【源码依据，`contracts.d.ts:262`】 |
| `entities?` | `string[]` | 实体数组 | 【源码依据，`contracts.d.ts:263`】 |
| `source?` | `user \| agent \| external` | 来源枚举 | 【源码依据，`contracts.d.ts:215-216,264`】 |
| `memoryBodyId?` | `string` | 目标 Space | 【源码依据，`contracts.d.ts:265`】 |
| **`label`** | **无原生字段** | — | 【源码依据，`contracts.d.ts:258-266` 全字段枚举】 |
| **`confidence`** | **写入侧无字段** | — | 【源码依据，同上】 |
| **自由 `metadata`** | **无写入字段** | — | 【源码依据，同上】 |

### 6.2 检索结果 `Insight`（可读回的字段）

| 字段 | 类型 | 备注 | 证据 |
|---|---|---|---|
| `id / content` | `string` | 主键与正文 | 【源码依据，`contracts.d.ts:224-225`】 |
| `category / importance / tags / entities / source` | 同写入 | 回读 | 【源码依据，`contracts.d.ts:226-230`】 |
| `score / normalizedScore / relevanceTier / federatedScore` | number/枚举 | 相关性 | 【源码依据，`contracts.d.ts:231-234`】 |
| `confidence?` | `string` | **读侧存在，写侧不接收**；native 适配器在有相似度时会删除该字段 | 【源码依据，`contracts.d.ts:235`；`provider-mnemon-native/lib/index.js:276`】 |
| `intent / matchedVia / createdAt / depth / edgeType` | string/number | 检索上下文 | 【源码依据，`contracts.d.ts:236-240`】 |
| `memoryBodyId / memoryBodyName / memoryProviderId / memoryProviderLabel / externalUri` | — | 归属与出处 | 【源码依据，`contracts.d.ts:241-246`】 |

### 6.3 metadata 落点与过滤能力

| 维度 | 事实 | 证据 |
|---|---|---|
| mem0 写入 metadata | `{source:"dsh-mnemon", category?, importance?, tags?, entities?}`；**无 label/confidence 槽位** | 【源码依据，`provider-mem0/lib/index.js:124-130`】 |
| native 写入 | `--cat --imp --source --tags --entities` 透传给 CLI；无 metadata 键值通道 | 【源码依据，`provider-mnemon-native/lib/index.js:292-311`】 |
| 检索过滤条件 | `query / mode / limit / category / source / intent / memoryBodyIds / inspect`；**不能按 tag、label、confidence、任意 metadata 过滤** | 【源码依据，`contracts.d.ts:248-257`；mem0 搜索 filters 仅 `user_id/agent_id`（`provider-mem0/lib/index.js:158-165`）】 |

### 6.4 长度上限（实测/源码取值）

| 对象 | 上限 | 来源 | 证据 |
|---|---|---|---|
| runtime 单条正文 | **8192 字节**（UTF-8） | `RUNTIME_ENTRY_MAX_BYTES` | 【源码依据，`source-runtime/lib/contracts-C3uoaLSZ.js:52`；校验 `source-runtime/lib/index.js` 导入】 |
| native 批量写入正文 | **8000 字符**（超出走单条路径） | source-memory-spaces 批量分流 | 【源码依据，`source-memory-spaces/lib/index.js:2916`】 |
| 检索 query | **500 字符** | source-memory-spaces | 【源码依据，`source-memory-spaces/lib/index.js:2652`】 |
| Space 名 / 描述 | 100 / 1000 字符 | contracts 常量 | 【源码依据，`source-memory-spaces/lib/contracts.js:63-64`】 |
| 实体名 | 200 字符 | source-memory-spaces | 【源码依据，`source-memory-spaces/lib/index.js:1718`】 |
| mem0 provider 正文上限 | 插件侧**未做长度校验**，直传 `request.content` | provider-mem0 | 【源码依据，`provider-mem0/lib/index.js:117-120`】 |

---

## 7. Q6 容量报错来源与路由规则

### 7.1 报错精确定位

| 项 | 值 | 证据 |
|---|---|---|
| 抛出类 | `RuntimeMemoryCapacityError` | 【源码依据，`source-runtime/lib/index.js:173-187`】 |
| 错误码 | `code = "runtime-capacity"` | 【源码依据，`source-runtime/lib/index.js:178`】 |
| 报错原文模板 | `` `Would exceed ${target} runtime memory capacity: ${projected} bytes (current ${used}, limit ${limit}). Archive and compact runtime memory before retrying.` `` | 【源码依据，`source-runtime/lib/index.js:180`】 |
| `target` | `memory`（MEMORY.md）/ `user`（USER.md） | 【源码依据，`source-runtime/lib/index.js:179-184`；`contracts-C3uoaLSZ.js:45-48`】 |
| 所属层 | **runtime 本地文件记忆**（`runtime/memories.json` → USER.md/MEMORY.md），不是 Memory Space，不是 mem0 | 【源码依据，`contracts-C3uoaLSZ.js:43-49`】 |

### 7.2 阈值常量与配置键

| 常量 / 配置键 | 默认值 | 上限 | 证据 |
|---|---|---|---|
| `RUNTIME_MEMORY_LIMITS.memory` | **10240 字节** | — | 【源码依据，`contracts-C3uoaLSZ.js:2,21-24`】 |
| `RUNTIME_MEMORY_LIMITS.user` | **4096 字节** | — | 【源码依据，`contracts-C3uoaLSZ.js:3,21-24`】 |
| `MAX_RUNTIME_MEMORY_LIMIT_BYTES` | — | **1048576（1 MiB）** | 【源码依据，`contracts-C3uoaLSZ.js:4`】 |
| 配置键 `memoryLimitBytes` | 10240 | `<= 1048576` | 【源码依据，`source-runtime/lib/index.js:17,30`】 |
| 配置键 `userLimitBytes` | 4096 | `<= 1048576` | 【源码依据，`source-runtime/lib/index.js:18,31`】 |
| 单条上限 | 8192 字节 | — | 【源码依据，`contracts-C3uoaLSZ.js:52`】 |
| pinned 投影预算 | 1536 字符 | 超出抛 pinned budget 错误 | 【源码依据，`contracts-C3uoaLSZ.js:9,15-20`】 |

### 7.3 路由规则（什么写 runtime，什么写 Space）

| 写入内容 | 应走 | 依据 |
|---|---|---|
| 当前回合工作笔记、短周期上下文、待办性提示 | runtime 记忆（USER.md/MEMORY.md），受上述字节预算约束 | 三档策略：runtime 常驻，其余按需读取【源码依据，`README.zh-CN.md:76`；`dsh-mnemon-strategy-default-three-tier` 角色 `working-context/narrative/durable-evidence`】 |
| 长期事实、决策、偏好、跨会话证据 | **Memory Space**（mem0 / native provider），不走 runtime 字节预算 | 【源码依据，`contracts.d.ts` RememberRequest→provider；native/mem0 provider 实现】 |
| 触发 `runtime-capacity` 时 | 先归档/压缩 runtime；不应把 durable 记忆塞进 runtime 规避 | 报错原文指引【源码依据，`index.js:180`】 |

> 现场故障「经验随意写库触发 mem0 容量上限 `would exceed memory runtime memory capacity`」：**该报错字符串来自 runtime 本地记忆，不是 mem0 服务端配额**。若现场确实出现 mem0 侧容量拒绝，那是 mem0 服务端返回的 HTTP 错误，插件只透传 `status`（见 §9.2），插件内没有 mem0 容量常量。【源码依据，`provider-mem0/lib/index.js:64-73`；推断待验证：抓包 mem0 拒绝响应原文】

---

## 8. Q7 去重 / 合并 / 冲突 / 审计 / provenance

### 8.1 去重与合并

| Provider | 写入行为 | 证据 |
|---|---|---|
| Mnemon Native | CLI 默认执行重复/冲突检测；`--no-diff` 跳过；`rememberMany` 先按 `content` 精确匹配，已存在的记 `skipped` 并复用原 id；批量导入返回 `imported/updated/skipped/auto_pruned_ids`；检索结果可带 `superseded` | 【源码依据，`provider-mnemon-native/lib/index.js:312-351,270`；`18-cli-help.txt` remember `--no-diff`；实测 receipts `diff_suggestion: ADD`、`auto_pruned: 0`（`19-harness-output.txt`）】 |
| Mem0 | 去重/抽取在 mem0 服务端；插件侧 `messages` 直发，不带去重键；平台模式写入 `action: "queued"`（异步抽取），自托管 `action: "stored"` | 【源码依据，`provider-mem0/lib/index.js:111-141`；descriptor `writeMode: "async-extracting"`（`descriptor-b9jA-rLJ.js:24`）】 |

### 8.2 冲突标记

| 层 | 标记 | 证据 |
|---|---|---|
| Native | receipt `diff_suggestion`（实测 `ADD`）；`causal_candidates`、`edges_created`；被取代项 `superseded: true` | 【已实测，`19-harness-output.txt`；源码 `native/index.js:270,359-403`】 |
| Runtime | 修订冲突错误码 `revision-conflict`：「runtime memory changed while archival was running」 | 【源码依据，`source-runtime/lib/index.js:188-194`】 |
| Documents | 同样有 `document-capacity` / `revision-conflict` | 【源码依据，`source-documents/lib/index.js:59,69`】 |
| Mem0 | 客户端不打冲突标记；回传 `eventId` / `status` | 【源码依据，`provider-mem0/lib/index.js:134-140`】 |

### 8.3 审计字段（能不能记录 id / 来源 / 操作者）

| 维度 | 事实 | 证据 |
|---|---|---|
| 写入回执 id | native 返回 insight `id`；mem0 返回 `eventId`；DSH 层 `MemoryMutationReceipt {id, viewId, offerId, sourceInstanceKey, status, completion, committedAt, revision, details}` | 【源码依据，`core/contracts/view.d.ts:306-316`】 |
| 来源 | `source: user \| agent \| external`；mem0 metadata 固定 `source: "dsh-mnemon"` | 【源码依据，`contracts.d.ts:215-216`；`provider-mem0/lib/index.js:125`】 |
| 操作者身份 | **无 actor/operator/createdBy 字段**；runtime 条目 `origin = {machine, label, at}`（机器名/标签/时间，非人或调用方身份） | 【源码依据，`source-runtime/lib/contracts.d.ts:5-19`】 |
| 检索 provenance | `source / createdAt / score / normalizedScore / relevanceTier / intent / matchedVia / memoryBodyId / memoryBodyName / memoryProviderId / memoryProviderLabel / externalUri` | 【源码依据，`contracts.d.ts:223-246`；实测 native show 回读字段（`19-harness-output.txt` §5）】 |

**结论**：审计「谁写的」必须由适配层在外挂审计库记录（调用方、scope、Space、记忆 id、时间）；dsh-mnemon 原生不提供操作者维度。

---

## 9. Q8 限流 / 幂等 / 并发 / 错误码

### 9.1 限流与幂等

| 项 | 事实 | 证据 |
|---|---|---|
| Rate limit | 插件源码内**未发现**限流/排队/重试节流 | 【源码依据，全量检索 `rateLimit/throttle` 无命中】 |
| 幂等键 | **无幂等键字段**；写入请求无 client-request-id；mem0 去重靠服务端抽取 | 【源码依据，`contracts.d.ts:258-266`；`provider-mem0/lib/index.js:114-131`】 |
| 并发同一 scope | 本地存储走目录/文件锁：`withMemoryStorageLock`、`.memories.lock`（陈旧阈值 30 s）；native runner 在锁内执行；mem0 侧并发语义由服务端保证 | 【源码依据，`source-memory-spaces/lib/index.js:1229`；`contracts-C3uoaLSZ.js:49-50`；`native/index.js` 经 runner 调用】 |

### 9.2 错误码 / 错误来源清单（源码实测枚举）

| 错误码 / 形态 | 出处 | 证据 |
|---|---|---|
| `runtime-capacity` | runtime 容量超限 | 【源码依据，`source-runtime/lib/index.js:178`】 |
| `revision-conflict` | runtime 修订冲突 | 【源码依据，`source-runtime/lib/index.js:189`】 |
| `document-capacity` | documents 容量超限 | 【源码依据，`source-documents/lib/index.js:59`】 |
| `revision-conflict` | documents 修订冲突 | 【源码依据，`source-documents/lib/index.js:69`】 |
| `settings-rejected` / `bad-request` / `internal` | 主插件设置与请求校验 | 【源码依据，`index.js:7997,8007,16888,16898,19460,19726,19740`】 |
| `strategy-fallback` / `strategy-extension-inactive` | 策略组合 | 【源码依据，`runtime-BKliBkAc.js:533,537`】 |
| `memory-composition-unavailable` / `not-composed` / `missing-source` / `missing-strategy` / `composition-rejected` | 组合图 | 【源码依据，`runtime-BKliBkAc.js:1016,1044,1061,1065,1077`】 |
| `unsupported-source-role` | 三档策略 | 【源码依据，`dsh-mnemon-strategy-default-three-tier/lib/index.js:539,542`】 |
| HTTP 错误 | `Error` 带 `status` 属性，文案 `${label} HTTP ${status}: ${detail}`；超时 `request timed out after ${timeoutMs}ms`；中止 `aborted`；默认超时 15 s | 【源码依据，`source-memory-spaces/lib/provider-sdk.js:70-109`】 |
| CLI 错误 | `MnemonCliError`，reason：`launch / timeout / output-limit / no-database / aborted` | 【源码依据，`source-memory-spaces/lib/index.js:1148-1169,1199-1224`】 |

---

## 10. Q9 一期 mem0 provider 配置与既有代理关系

### 10.1 配置字段（descriptor 实测）

| 键 | scope | 类型 | 必填 | 默认值 | 证据 |
|---|---|---|---|---|---|
| `endpoint` | service | url | 是 | `https://api.mem0.ai` | 【源码依据，`provider-mem0/lib/descriptor-b9jA-rLJ.js:28-36`】 |
| `apiKey` | service | secret | 否 | — | 【源码依据，`descriptor-b9jA-rLJ.js:37-43`】 |
| `mode` | service | select：`platform \| self-hosted` | 是 | `platform` | 【源码依据，`descriptor-b9jA-rLJ.js:45-61`】 |
| `userId` | memory | text | 是 | `dsh-user` | 【源码依据，`descriptor-b9jA-rLJ.js:63-71`】 |
| `agentId` | memory | text | 是 | `dsh` | 【源码依据，`descriptor-b9jA-rLJ.js:72-80`】 |
| `rerank` | memory | boolean | 否 | `false` | 【源码依据，`descriptor-b9jA-rLJ.js:81-89`】 |

### 10.2 请求映射（实测源码）

| 操作 | platform 路径 | self-hosted 路径 | 请求体 / 鉴权 | 证据 |
|---|---|---|---|---|
| 写入 | `POST /v3/memories/add/` | `POST /memories` | `messages:[{role:"user",content}]`、`user_id`、`agent_id`、`metadata{source,category,importance,tags,entities}`；self-hosted 加 `infer:false` | 【源码依据，`provider-mem0/lib/index.js:111-133`】 |
| 检索 | `POST /v3/memories/search/` | `POST /search` | `{query, filters:{user_id,agent_id}, top_k: limit ?? 10, rerank?}` | 【源码依据，`provider-mem0/lib/index.js:75-89,158-165`】 |
| 列举 | `GET /v3/memories/?page=1&page_size=` | `GET /memories?filters&limit` | category 仅在 list 请求体 `categories` 中 | 【源码依据，`provider-mem0/lib/index.js:91-110`】 |
| 实体发现 | `/v1/entities` | `/entities` | — | 【源码依据，`provider-mem0/lib/index.js:35-62`】 |
| 删除 | `DELETE /v1/memories/{id}` | `DELETE /memories/{id}` | — | 【源码依据，`provider-mem0/lib/index.js:143-157`】 |
| 鉴权 | `Authorization: Token <apiKey>` | `X-API-Key: <apiKey>` | apiKey 去掉 `Token `/`Bearer ` 前缀 | 【源码依据，`provider-mem0/lib/index.js:166-170`】 |

### 10.3 与本项目红线直接相关的两点

1. **provider 自己写 `user_id` / `agent_id`**：取值来自该 Space 的 connection 配置（`userId`/`agentId`），不是从当前会话/调用方实时推导；`"*"` 时过滤条件省略，写入回退默认 `dsh-user`/`dsh`。【源码依据，`provider-mem0/lib/index.js:121-122,158-164`】
   - 对红线的含义：业务插件**仍接触不到 mem0 标识**，但适配层必须在「建 Space / 配 connection」阶段把四级作用域对应的 `userId/agentId` 绑定好；运行时透传 scope 对象，不在插件侧拼标识。
2. **与既有 `mem0-auth-proxy` 的关系**：本地仓库 `dsh-api` 与文档中未检索到 mem0 代理配置（0 命中）；按 provider 机制，代理应作为 `endpoint` 指向（反代注入 apiKey），插件侧只认 endpoint + apiKey 两个 service 字段。【推断待验证，验证命令：核对 dsh-api/compose 中 mem0-auth-proxy 的监听地址与鉴权头，把其地址填入 Space connection.endpoint】

---

## 11. Q10 实测链路（Native provider + x64 CLI）

### 11.1 被测组件

| 组件 | 版本 / 路径 | 证据 |
|---|---|---|
| CLI 包 | `@mnemon-dev/mnemon@0.2.14-linux-x64`，ELF 64-bit x86-64 静态链接，二进制 23 593 144 B（23.59 MB），tgz 9 108 137 B（9.11 MB），fileCount 6 | 【已实测，`16b-binary-meta.txt`；`17-binary-smoke.txt:8,13`】 |
| 二进制 | `…/native/package/bin/mnemon`，`mnemon version 0.2.14` | 【已实测，`17-binary-smoke.txt`】 |
| provider 适配器 | `dsh-mnemon-provider-mnemon-native@0.5.12`，从 `~/mnemon-probe/work/node_modules` 加载 | 【源码依据，`02-fetch.log:249-251`；`harness.mjs:7`】 |
| 数据目录 | `~/mnemon-probe/native/data`；库文件 `data/probe-space/mnemon.db` | 【已实测，`19-data-files.txt`；`17-binary-smoke.txt` status `db_path`】 |

### 11.2 Harness 与真实 host 的差异

- Harness 复刻了 host runner 的 argv 约定：`mnemon --data-dir <dir> --store <id> <command…>`，直接实例化 `MnemonNativeProvider` 调 `remember / search / status`。【源码依据，`source-memory-spaces/lib/index.js:1183-1201`；`harness.mjs:18-37`】
- **未走**：cordis 容器、Agent 回合、`mnemon_remember/recall` 工具注册、视图/策略组合、Llm 引导写回。差异原因：headless 起完整链路需要 LLM 凭证。【推断待验证，验证命令：§3.3 的 headless 探针任务】

### 11.3 写入实测（3 条）

| # | content 摘要 | category | importance | source | tags / entities | receipt |
|---|---|---|---|---|---|---|
| 1 | 一期采用 mem0 作为记忆存储 provider，native 仅备选 | fact | 4 | user | tags `mem0,一期`；entity `DSH` | `action: added`，id `d25b3e61-…`，`diff_suggestion: ADD`，`created_at: 2026-11-22T14:34:43Z` |
| 2 | 适配器层负责四级作用域映射，插件不得自行拼 mem0 user_id | decision | 5 | user | tags `作用域,隔离`；entity `适配器层` | `action: added`，id `7472ccfe-…`，建 2 条 temporal 边 |
| 3 | 汇报材料蓝底白字黄突出公文风格 | preference | 2 | user | tags `汇报风格` | `action: added`，id `37733c6a-…` |

【已实测，`19-harness-output.txt` §1；status：`totalInsights: 3, edgeCount: 6, oplogCount: 5, dbSizeBytes: 94208`，§4】

### 11.4 检索实测

| 查询 | 模式 | 命中 | 证据 |
|---|---|---|---|
| `mem0` | basic | 命中 #2（decision，首位）、#1（fact） | 【已实测，`20-recall-diag.txt:1-38`】 |
| `作用域` | basic | 命中 #2 | 【已实测，`20-recall-diag.txt:41-61`】 |
| `mem0` | token search | #2/#1，`score: 1` | 【已实测，`20-recall-diag.txt:64-89`】 |
| `user_id` | token search | 命中 #2 | 【已实测，`20-recall-diag.txt:92-106`】 |
| `汇报` | smart recall | #3（preference）列首位，`score: 0.75`，信号 keyword=1、graph=1、similarity=0 | 【已实测，`20-recall-diag.txt:204-232`】 |
| 整句中文 `一期 mem0 用什么存储` | basic | **0 命中**（无 embedding 服务，相似度信号为 0；basic 按词元匹配，整句未拆出命中词） | 【已实测，`19-harness-output.txt:155-162`；`20-recall-diag.txt:134-139` 信号 `similarity: 0`】 |

### 11.5 落库与回读

- 库文件：`/home/raticat/mnemon-probe/native/data/data/probe-space/mnemon.db`（94208 B）。【已实测，`19-data-files.txt`】
- `mnemon show <id>` 回读字段：`id, content, category, importance, tags, entities, source, access_count, created_at, updated_at`。【已实测，`19-harness-output.txt` §5】
- 日志：`mnemon log` 记录每条 remember/recall 的时间、操作、命中数。【已实测，`19-harness-output.txt` §5 log 段】

> 生产一期 provider 仍是 mem0；native 链路仅用于验证 provider 适配器契约与本地备选可行性，未替换存储层。

---

## 12. Q11 Node 22 兼容

| 检查点 | 结果 | 证据 |
|---|---|---|
| 容器 | `node:22-alpine`，`v22.23.5`，npm `10.9.9`，x86_64 | 【已实测，`21-node22.txt:1-4`】 |
| 安装 | `npm i dsh-mnemon@0.5.52 --omit=dev`，`added 34 packages`，`INSTALL_EXIT=0` | 【已实测，`21-node22.txt:6-8`】 |
| 包引擎 | 主包与 3 个子包 `engines.node: ">=20"`，22.23.5 满足 | 【已实测，`21-node22.txt:10-13`】 |
| 主包 import | 导出 `[Config, apply, inject, name, provide]`，`MAIN_IMPORT_EXIT=0` | 【已实测，`21-node22.txt:15-17`】 |
| provider import | mem0 / native 均导出 `{id, apply}`，`PROVIDER_IMPORT_EXIT=0` | 【已实测，`21-node22.txt:19-21`】 |

**与镜像 Node 24 的差异**：镜像运行时 `v24.22.1`；Node 22 侧本轮只验证模块加载与安装，**未引导完整 cordis 宿主**（同 §3.3 限制）。README 建议 Node 22.19+，22.23.5 高于该建议； engines 声明仅 `>=20`。【源码依据，`README.zh-CN.md:98`；`02-main-package.json:51`】

---

## 13. Q12 契约适配映射表与适配器接口草案

### 13.1 写入契约 `{scope, content, label, confidence}` → 实际 API

| 契约字段 | dsh-mnemon 实际落点 | 直接可用？ | 缺口与责任 |
|---|---|---|---|
| `scope`（四级 `platform/user/project/assistant`） | 上游先解析到目标 Memory Space（`memoryBodyId`）；操作层 scope `{storage, workspaceId, sessionId, agentId}` | 部分 | 原生无四级枚举；**适配层**做 scope→Space 解析与绑定；dsh-mnemon 侧不接收运行时 scope 对象【源码依据，`contracts.d.ts:258-266`；`index.d.ts:7-12`】 |
| `content` | `RememberRequest.content` | ✅ 直接可用 | 长度约束：runtime 8192 B；native 批量 8000 字符；mem0 直传（§6.4） |
| `label` | 无原生字段；可落 `tags[]`（首元素或约定前缀如 `label:xxx`），或映射到 `category` 枚举 | ❌ 需适配层转换 | 若要结构化按 label 检索，**dsh-mnemon 侧待办**：RememberRequest 增加 label/metadata 字段（本轮不改源码）；检索侧也需对应过滤 |
| `confidence` | 写入侧无字段；读侧 Insight 有 `confidence?: string`。一期建议：适配层外挂审计库记录；或并入 `tags`/metadata 约定位 | ❌ 需适配层外挂 | **dsh-mnemon 侧待办**：写入接收 confidence 并持久化、检索回传；当前 mem0 metadata 也无该槽位 |
| （附带）`category` | `RememberRequest.category` 枚举 | ✅ 可用 | 契约未带时由适配层默认 `general` |
| （附带）`importance` | `RememberRequest.importance` | ✅ 可用 | 映射权重由适配层定 |
| （附带）`source` | `RememberRequest.source`：`user/agent/external` | ✅ 可用 | 适配器侧应固定传 `agent` 或 `external`，不要冒充 `user` |
| （附带）`entities` / `tags` | `entities[]` / `tags[]` | ✅ 可用 | label/confidence 的临时兜底槽位 |

### 13.2 检索契约 `{scope, query, top_k}` → 实际 API

| 契约字段 | dsh-mnemon 实际落点 | 直接可用？ | 缺口与责任 |
|---|---|---|---|
| `scope` | `memoryBodyIds: string[]`（Space 白名单）；视图层 scope 标签 | 部分 | 适配层按四级作用域解析出允许的 Space 列表；provider 内 user/agent 隔离靠 Space connection（mem0） |
| `query` | `SearchRequest.query` | ✅ 直接可用 | 上限 500 字符；整句中文在无 embedding 时 basic 模式召回弱（§11.4） |
| `top_k` | `SearchRequest.limit`（mem0 映射 `top_k`） | ✅ 直接可用 | native 默认 `defaultRecallLimit: 10`；mem0 默认 10 |
| （附带）模式 | `mode: smart \| keyword \| basic` | ✅ 可用 | 无 embedding 服务时 smart 退化为 keyword/graph 信号 |
| （附带）过滤 | `category / source / intent` | ✅ 可用 | **不能**按 label/confidence/tag/metadata 过滤 |
| 回传字段 | `Insight[]`：id/content/category/importance/tags/entities/source/score/createdAt/memoryBodyId/… | ✅ 可用 | 适配器需归一到本项目记忆 DTO；provenance 字段透传 |

### 13.3 插件侧适配器接口 TS 签名草案（不要求实现）

```ts
// packages/shared/src/memory/memory-adapter.contract.ts（草案，本轮不落地实现）

/** 本项目四级作用域（适配层内部模型，不下发给 dsh-mnemon） */
export type ContractScope =
  | { level: "platform" }
  | { level: "user"; userId: string }
  | { level: "project"; projectId: string; userId?: string }
  | { level: "assistant"; assistantId: string; projectId?: string; userId?: string };

export interface MemoryWriteInput {
  scope: ContractScope;
  content: string;
  /** 自由标签；适配层暂存 tags/外挂库，dsh-mnemon 原生无 label 字段 */
  label?: string;
  /** 0..1；适配层外挂记录，dsh-mnemon 写入侧不接收 */
  confidence?: number;
  category?: "preference" | "decision" | "fact" | "insight" | "context" | "general";
  importance?: 1 | 2 | 3 | 4 | 5;
  tags?: string[];
  entities?: string[];
  /** 调用方标识，仅写适配层审计，不进入 dsh-mnemon 请求体 */
  actor?: { kind: "self-iteration" | "prestep" | "user"; id: string };
}

export interface MemoryReadInput {
  scope: ContractScope;
  query: string;
  topK: number;
  mode?: "smart" | "keyword" | "basic";
  category?: MemoryWriteInput["category"];
}

export interface MemoryRecord {
  id: string;
  content: string;
  scope: ContractScope;
  label?: string;
  confidence?: number;
  category?: string;
  tags?: string[];
  entities?: string[];
  source?: string;
  score?: number;
  createdAt?: string;
  /** 原生出处：Space / provider */
  provenance?: { memoryBodyId?: string; memoryProviderId?: string; memoryProviderLabel?: string };
}

export interface MemoryAdapter {
  /** 写入：内部解析 scope → Memory Space，再提交 dsh-mnemon 收口层 */
  write(input: MemoryWriteInput): Promise<{ id: string; status: "committed" | "queued" | "partial" | "failed" }>;
  /** 检索：内部解析 scope → memoryBodyIds 白名单 */
  read(input: MemoryReadInput): Promise<{ records: MemoryRecord[] }>;
}
```

### 13.4 缺口归属清单

| 缺口 | 归属 | 备注 |
|---|---|---|
| 四级作用域 → Space 解析与绑定 | **适配层补** | dsh-mnemon 只认 `memoryBodyId` 与自由字符串标签 |
| `label` 结构化存储与检索 | 一期适配层兜底（tags/外挂库）；**dsh-mnemon 侧待办**：契约加字段 | 本轮不改源码 |
| `confidence` 写入持久化 | 一期适配层外挂；**dsh-mnemon 侧待办** | 读侧已有 `confidence?: string` |
| 操作者审计（actor） | **适配层外挂审计库** | 插件原生无 actor 字段 |
| 后台任务可编程 add/search 入口 | **待宿主能力核实**：当前服务面只有 `installContributions`；需确认工具代调或 RPC 在 headless 后台可否使用 | 见 §4.3、§3.3 待验证项 |
| mem0 代理 endpoint 对接 | 适配层部署配置 | 见 §10.3 待验证 |

---

## 14. 待验证项清单

| # | 待验证项 | 验证命令 / 方法 | 阻塞的结论 |
|---|---|---|---|
| V1 | 断网环境整包离线安装（34 包 vendored） | 断网容器 `npm install --offline --cache <dir> dsh-mnemon@0.5.52` 或解压 node_modules 快照 | Q1「离线可装」仅做到纯 JS 审计，未做断网复跑 |
| V2 | headless 真实 `apply(ctx)` 激活与工具注册（见附录 B） | 配置可用 LLM 后 `dsh headless "<探针任务>"`，观察 `mnemonMemory` 服务、`mnemon_remember/recall` 注册 | Q2 激活深度、Q3 后台代调可行性 |
| V3 | 低于引擎区间的 DSH 版本失败报错原文 | `0.2.0-rc.1` 容器重复 §3.2 安装 | Q2 版本边界负对照 |
| V4 | Node 22 下完整 cordis 激活 | node:22 容器内起 headless profile（同 V2） | Q11 仅验证 import/安装 |
| V5 | mem0 服务端容量/拒绝响应原文 | 对接 mem0-auth-proxy 后抓 HTTP 4xx/4xx body | Q6 现场故障是否含服务端配额 |
| V6 | mem0-auth-proxy 监听地址、鉴权头与 Space connection 对接 | 核对 dsh-api/compose 代理配置，填入 `endpoint/apiKey/mode` | Q9 代理关系 |
| V7 | 无 embedding 服务时 smart 召回下限与中文整句召回质量 | 起本地 nomic-embed-text（Ollama）后对比 basic/smart 命中 | Q10 检索效果 |
| V8 | 并发写同一 Space 的竞态与回执一致性 | 并发 N 路 `remember` 压测，核对 receipt 与 oplog | Q8 并发行为 |
| V9 | 工具代调在纯后台任务（无存活 Agent）中的可用性（见附录 B） | 后台任务上下文取工具句柄并执行 `mnemon_remember` | §4.3 适配器落地路径 |

---

## 15. 证据索引（绝对路径）

### 15.1 脚本与输出（`D:\DoubaoRepo\DSHAgent\_probe\plugin\mnemon\`）

| 文件 | 内容 |
|---|---|
| `01-vm-env.py` / `01-vm-env.txt` | VM 与镜像基线（dsh 0.2.1-rc.3、node 24.22.1、镜像内无 mnemon） |
| `02-fetch-package.py` / `02-fetch.log` | npmmirror 元数据、npm pack 清单、依赖树、体积 |
| `02-main-package.json` | 主包 manifest（engines/dependencies/peerDependencies/dsh） |
| `02-metadata.json` | 注册表原始元数据（692 KB） |
| `02-metadata-0.5.52.json` | 清洗后的 0.5.52 字段 |
| `02-npm-ls-all.json` | `npm ls --all --json` 全量树 |
| `02-cordis.patch.yml` | 包内 bundle patch（勿复制进 profile） |
| `03-pull-source.py` | 源码回拉脚本 |
| `04-inspect-image.py` / `.txt` | dsh CLI、profile 目录、镜像布局 |
| `05-entrypoint.py` / `.txt` | entrypoint、注册表可达性 |
| `06-dsh-cli.py` / `.txt`、`07-dsh-home.py` / `.txt`、`08-home-resolve.py` / `.txt` | CLI 实现与 DSH_HOME 解析 |
| `09-pull-plugin-cli.py`、`09-plugin-cli.js`、`09-dsh-bin.js`、`09-profile-boot.js` | plugin 子命令实现回拉 |
| `10-preflight.py` / `.txt` | pnpm/Node22/mnemon 包预检 |
| `11-q2-install.py`、`11b-q2-bg.py` / `11b-q2-install.txt` | **Q2 容器内安装 + dump-config 实测** |
| `12-check-q2.py`、`13-inspect-containers.py`、`14-inspect-json.py`、`15-cleanup-stray.py`、`15b-cleanup.py` | 残留容器核对与清理记录 |
| `16-mnemon-binary.py`、`16b-binary-meta.py` / `16b-binary-meta.txt` | mnemon x64 包获取与 tgz/二进制体积、dist 元信息落盘 |
| `17-binary-smoke.py` / `.txt` | 二进制版本/help/status |
| `18-cli-help.py` / `.txt` | remember/recall/search/show 子命令参数 |
| `harness.mjs` | **Q10 最小 harness（provider 适配器 + runner）** |
| `19-run-harness.py` / `19-harness-output.txt` / `19-data-files.txt` | add→search 实测输出与落库清单 |
| `20-recall-diag.py` / `.txt` | 各模式/关键词检索命中对照 |
| `21-node22.py` / `.txt` | **Q11 Node 22 安装与 import 实测** |
| `22-offline-audit.py` / `.txt` | 离线审计（原生二进制/脚本/体积/残留容器） |
| `23-postinstall-audit.py` / `.txt` | install 脚本与 optional 依赖审计 |

### 15.2 解包源码（`D:\DoubaoRepo\DSHAgent\_probe\plugin\mnemon\src\`）

| 路径 | 用途 |
|---|---|
| `src/extract/dsh-mnemon/` | 主包解包（lib/index.js、runtime-BKliBkAc.js、extension-sdk.js、types/**） |
| `src/work/node_modules/dsh-mnemon-provider-mem0/lib/index.js`、`descriptor-b9jA-rLJ.js` | mem0 provider 实现与字段描述 |
| `src/work/node_modules/dsh-mnemon-provider-mnemon-native/lib/index.js` | native provider 适配器 |
| `src/work/node_modules/dsh-mnemon-source-memory-spaces/lib/contracts.d.ts`、`index.js`、`provider-sdk.js` | Space 契约、provider SDK、HTTP 基类 |
| `src/work/node_modules/dsh-mnemon-source-runtime/lib/index.js`、`contracts-C3uoaLSZ.js`、`contracts.d.ts` | runtime 容量报错与常量 |
| `src/work/node_modules/dsh-mnemon-source-documents/lib/index.js` | documents 容量/冲突错误码 |
| `src/work/node_modules/dsh-mnemon-strategy-scoped/lib/index.js` | 范围组合策略 |
| `src/work/node_modules/dsh-mnemon-strategy-default-three-tier/lib/index.js` | 三档角色与 unsupported-source-role 错误码 |

### 15.3 VM 侧残留证据目录

- `/home/raticat/mnemon-probe/`：`pack/`（tgz）、`extract/`（主包解包）、`work/`（node_modules 依赖树 + harness.mjs）、`native/`（x64 CLI 与测试库）、`metadata.json`、各探针脚本。
- 本轮未在 VM 常驻任何探针容器；`condescending_ritchie`（Created 态，归属未能确认）未纳入清理，见 §15.1 13/14/15 脚本记录。

---

## 附录 B：V2/V9 实测（headless 工具代调）

> 实测日期：2026-11-22。本附录为 §14 V2、V9 的补齐实测，不改动既有章节结论。
> 边界：仅测试 VM `192.168.66.10`；全部容器 `docker run --rm` 临时容器；DSH_HOME 与探针日志落在 VM 自建目录 `/home/raticat/mnemon-v9/`；未改既有部署、未连生产网 `192.168.11.x`、未改 dsh-mnemon 源码。

### B.1 环境与方法

- 镜像：`192.168.66.10:30002/myapps/deepseek-harness:devtools-min-0.2.1-rc.3`（dsh `0.2.1-rc.3`，Node `v24.22.1`）。
- fresh DSH_HOME（不复用既有 profile）内安装两件：`dsh-mnemon@0.5.52` + 自研探针 `mnemon-toolcall-probe@0.1.0`。探针复用 A 线 dsh-facts 的 fake LLM adapter 思路：本地注册 `probe-fake` adapter，overlay 把 `agent-default-model` 切到 `provider: probe-fake / model: probe-model`，无需外部 LLM 凭证。
- headless 回合命令：`dsh --profile headless --patch /overlay.yml --json "Reply with one short sentence."`；回合 `RC=0`，墙钟 2.429s，探针末条事件 bootAge 1898ms。
- 探针钩子与取证：
  - `agent/pre-step`：代调 `mnemon_recall`；
  - `agent/turn-stopping`：代调 `mnemon_remember` 两次——带存活 agent 一次；省略 `agent` 的负对照一次（模拟后台任务 / 无可活 Agent 上下文）。
  - 记录：tools 服务句柄形状、工具是否注册（全局视图 + 按 scope 视图）、调用成败与报错原文、两个时点 agent 是否可用、代调阻塞收尾时长。
- 最小代调代码（探针内 `attempt()`）：

```js
await ctx.tools.execute({
  callId: `probe-${randomUUID()}`,
  name: "mnemon_recall",            // 或 "mnemon_remember"
  arguments: { query: "..." },      // remember: { content, category, importance, tags, source }
  signal: abort.signal,
  agent,                            // 负对照省略该字段
});
```

### B.2 V2：headless 真实激活与工具注册 —— 通过

- 探针 `activate` 时 `ctx.tools` 存在，方法齐全：`get / register / guard / restrict / execute / schemas / executionMode / presentAs` 均为 `function`。
- 注册时序：activate 时刻全局工具视图为空（`globalSchemaNames: []`）；工具在 `agent/created` 贡献快照 reconcile 后注册。pre-step 时全局 schema 共 42 个，其中 17 个 `mnemon_*`（`mnemon_recall`、`mnemon_remember`、`mnemon_view_route`、`mnemon_view_action`、`mnemon_memory_bodies`、`mnemon_related`、`mnemon_status`、`mnemon_document_search`、`mnemon_document_create`、`mnemon_document_manage`、`mnemon_runtime_memory`、`mnemon_link`、`mnemon_forget`、`mnemon_memory_body_create`、`mnemon_memory_body_update`、`mnemon_memory_body_merge`、`mnemon_subagent_result`）；`ctx.tools.get("mnemon_recall")` 返回定义，`execute` 为 `function`。
- `mnemonMemory` 服务可达：`Object.isFrozen === true`，运行时枚举 `keys === ["installContributions"]`，无 add/search 可编程入口。

### B.3 V9：工具代调结果（run `v9a`，25 条事件）

| # | 时点 | 上下文 agent | 工具 | agent | 耗时 | 结果 | 报错原文 |
|---|---|---|---|---|---|---|---|
| 1 | pre-step | 主会话 `session-94167232-…` | `mnemon_recall` | 有 | 55ms | materialized failure | `Source Route is not offered by the current View: memory-spaces/recall` |
| 2 | pre-step | 记忆子代理 `mnemon-run-v1-4e6fd3dc-…` | `mnemon_recall` | 有 | 7ms | materialized failure | `Source Route is not offered by the current View: memory-spaces/recall` |
| 3 | turn-stopping | 记忆子代理 | `mnemon_remember` | 有 | 7ms | materialized failure | `Source Action is not offered by the current View: memory-spaces/remember` |
| 4 | turn-stopping | 记忆子代理 | `mnemon_remember` | **无** | 1ms | materialized failure | `Mnemon semantic operations require a live DSH agent` |
| 5 | turn-stopping | 主会话 `session-94167232-…` | `mnemon_remember` | 有 | 102ms | materialized failure | `memory subagent completed without recording its result` |
| 6 | turn-stopping | 主会话 `session-94167232-…` | `mnemon_remember` | **无** | 1ms | materialized failure | `Mnemon semantic operations require a live DSH agent` |

补充观测：

- **agent 可用性**：两个时点（pre-step、turn-stopping）`payload.agent` 均在场，`hasSession=true`、`hasCtx=true`、`disposed=null`；turn-stopping 钩子内 agent 尚未销毁。
- **阻塞时长**：主会话 turn-stopping 钩子总耗时 105ms（remember 102ms + 无 agent 负对照 1ms）；记忆子代理 turn-stopping 钩子总耗时 9ms。失败调用均未逃逸异常，以 `isError: true` 的物化结果返回，`content` 携带 `Error: <报文>` 文本。
- **主会话 remember 路径**：非子代理 agent 的 remember 走 `coordinator.remember`，派生记忆子代理 `mnemon-run-v1-…`；子代理结束未回写结果，父代理收到 `memory subagent completed without recording its result`。
- **失败层定位**：本 profile 未配置任何 Memory Space（body），View 无 pinned route/action，故带 agent 的调用在 View 绑定层被拒。源码锚点：recall route `lib/index.js:6781`、action `:6797`、`memory-spaces/remember` `:10137`、子代理结果 `:12429`、`requireAgent` `:17635`。该报错是「无 Space 绑定」而非「代调通路被策略拒绝」；配置 Space 后代调能否端到端成功，本轮按边界未展开验证（见 B.5 待办）。
- 回合落盘：`sessions/` 与 `storages/` 均无文件，未产生任何记忆写入残留。

### B.4 替代通路核查

- **内部服务 RPC**：`mnemonMemory` 冻结服务仅暴露 `installContributions`（运行时 keys 枚举见 B.2），无 add/search 方法，引擎内不存在第二条服务级读写通路。
- **provider 层直调**：上一轮 harness（`harness.mjs` / `19-harness-output.txt`）已在引擎外直连 `dsh-mnemon-provider-mnemon-native` 完成 add→search，回执 `action: added`；该通路绕开 DSH agent、scope、权限与 View 绑定，不属于引擎内代调。本轮未重复实现。

### B.5 结论（对一期 MemoryPort）

1. **后台 / 无存活 Agent 场景不可走工具代调**：省略 `agent` 即硬抛 `Mnemon semantic operations require a live DSH agent`（1ms 内失败），与 §3.3 静态结论一致。
2. **有存活 Agent 的回合内**：`ctx.tools.execute` 通路技术可达（工具注册可见、策略放行、结果物化），但语义正确性依赖已 pinned 的 Memory Space View；本轮零 Space 配置下 recall/remember 均在 View 层被拒。
3. 一期适配器若服务后台任务或非回合上下文，**不能依赖工具代调**；需走 provider 层直调或引擎外通路，并自行承担四级作用域映射、操作者审计与权限边界。
4. 待办（不属本轮边界）：配置一个 active Memory Space 后复跑 v9b，验证带 agent 代调能否端到端写入 / 召回。

### B.6 证据清单（绝对路径）

- 探针包：`D:\DoubaoRepo\DSHAgent\_probe\plugin\mnemon\v9-toolcall\probe-pkg\`（`index.js`、`package.json`、`cordis.patch.yml`、`prompt.txt`）
- 回合证据：`...\v9-toolcall\runs\v9a\probe\events.jsonl`；快照 `...\runs\v9a\probe\snapshots\request-1.json`、`request-2.json`、`request-3.json`；汇总 `...\runs\v9a\summary.json`；overlay `...\runs\v9a\overlay.yml`
- 安装 / 配置取证：`09_install_mnemon.stdout.txt`、`09_install_probe.stdout.txt`、`09_dump_config.stdout.txt`、`10_dump_full.stdout.txt`
- 编排脚本：`09_setup_and_run.py`、`13_make_summary.py`、`lib_ssh.py`
- 收尾核对：`11_containers.stdout.txt`（无新增常驻容器）、`12_sessions_storages.stdout.txt`（无落盘记忆）
- VM 侧目录：`/home/raticat/mnemon-v9/`（`dsh-home/`、`pkg/mnemon-toolcall-probe/`、`overlays/v9a.yml`、`runs/v9a/`）

