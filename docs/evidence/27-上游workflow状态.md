# B27-I07 · 门户仓上游 workflow 隔离核查（状态 / 触发条件 / push 到 main 影响估算）

> 核查对象：门户仓 `BuleFACE/librechat-dsh`（**private**，默认分支 `main`）。
> 核查基线：本地只读副本 `D:\DoubaoRepo\librechat-dsh`，`main @ 8d7821dc2bf4b6071f8c3579c4d2d9fde00376b0`（与远端 main sha 一致，见下节证据）。
> 核查方式：GitHub REST API 取 workflow `state`（enabled/disabled），本地只读副本逐个读 `.github/workflows/*.yml` 的 `on:` 段，两者取交集判定触发；**只核查、只记录**——未启用/停用任何 workflow（未 PATCH state）、未改 `.github` 下任何文件、未改仓库设置、未为观察行为触发任何 run。
> 核查日期：2026-12-03。额度口径：私有 Actions 计入 2000 分钟/月免费额度。

---

## 一、一句话结论

- 门户仓 `.github/workflows/` 共 **42** 个 workflow：**41 个上游带入 + 1 个 26 批新增**（`build.yml`）；API 状态 **42 个全部 `active`（启用），0 个 disabled**。
- 一次 **push 到 `main` 分支**：**必然触发 2 个**（无路径过滤）——自有 `build.yml`（portal-image-build）+ 上游 `repository-safety.yml`；**条件触发 5 个**（路径/路径忽略过滤命中才跑）；其余 **35 个不会被 main 分支 push 触发**（dev 分支过滤、仅 PR、仅定时、仅手动、可复用 `workflow_call`、`workflow_run` 或仅 tag 触发）。
- 按历史实测时长估算：普通一次 main push 必跑部分约 **6.6–7.2 分钟**；叠加条件命中项后，常见源码 push 约 **7.9–9.6 分钟**（不含镜像全量构建），命中镜像构建/版本发布路径时上限约 **32–74 分钟**（区间依据见第四节，无本仓成功样本的项已显式标注）。

---

## 二、核查命令与原始输出（证据）

### 2.1 仓库元信息（私有 / 默认分支 / main sha）

```powershell
. 'C:\Users\MR\AppData\Local\Doubao\User Data\Profile 3\.doubao\agent_mode\workspace\b27\ghapi.ps1'
Invoke-GH -Path '/repos/BuleFACE/librechat-dsh'
Invoke-GH -Path '/repos/BuleFACE/librechat-dsh/branches/main'
```

原始输出原文：

```text
full_name=BuleFACE/librechat-dsh private=True default_branch=main pushed_at=12/02/2026 17:46:48
main sha=8d7821dc2bf4b6071f8c3579c4d2d9fde00376b0
```

### 2.2 workflow 清单与启用状态

```powershell
Invoke-GH -Path '/repos/BuleFACE/librechat-dsh/actions/workflows?per_page=100'
```

原始输出原文（汇总）：

```text
total_count=42 returned=42
state active = 42
```

本地文件清点（只读目录，未改动）：

```powershell
Get-ChildItem -LiteralPath 'D:\DoubaoRepo\librechat-dsh\.github\workflows' -File | Measure-Object
# Count: 42（无子目录）
```

### 2.3 历史 Actions runs 分组与 main push 样本时长

```powershell
Invoke-GH -Path '/repos/BuleFACE/librechat-dsh/actions/runs?per_page=100'
# 逐 run 时长：Invoke-GH -Path "/repos/BuleFACE/librechat-dsh/actions/runs/<id>/timing"
```

原始输出原文（41 次 run 按 workflow 分组）：

```text
total_count(runs)=41
  31 x Build Helm Charts on Tag
  3 x Retry Failed Docker Builds
  2 x portal-image-build
  2 x Repository Safety
  2 x Sync Helm Chart Tags
  1 x Docker Dev Images Build
```

push → main 的 6 次 run（`run_duration_ms` 为墙钟时长，runner 均为 ubuntu-latest，1× 计费）：

```text
id=46911983366 | Sync Helm Chart Tags      | conclusion=success | created=12/02/2026 15:13:39 | run_duration_ms=144000
id=46911983082 | Docker Dev Images Build   | conclusion=failure | created=12/02/2026 15:13:39 | run_duration_ms=96000
id=46911983002 | Repository Safety          | conclusion=success | created=12/02/2026 15:13:39 | run_duration_ms=14000
id=46932829477 | Repository Safety          | conclusion=success | created=12/02/2026 17:19:26 | run_duration_ms=12000
id=46932829469 | portal-image-build         | conclusion=success | created=12/02/2026 17:19:26 | run_duration_ms=415000
id=46932829467 | Sync Helm Chart Tags       | conclusion=success | created=12/02/2026 17:19:26 | run_duration_ms=76000
```

push → 非 main 分支样本：

```text
id=46919964307 | branch=feat/26-ci-actions | portal-image-build | conclusion=success | run_duration_ms=385000
```

> 说明：31 次 "Build Helm Charts on Tag" 历史 run 的事件类型均为 `workflow_dispatch`（迁仓时手动触发），**不是** tag push；3 次 "Retry Failed Docker Builds" 由 `workflow_run` 触发。二者均不代表 push 触发行为。

---

## 三、全量 workflow 明细表（42 个）

状态列：`active` = API 中启用；本仓 42 个全部为 `active`。
"push→main" 列判定 = API 启用 ∩ `on:` 段命中 main 分支；`必跑` 表示无路径过滤，`条件` 表示受 `paths`/`paths-ignore` 过滤。

| # | 文件 | workflow name（API） | 状态 | push 触发 | pull_request 触发 | 其他触发 | push→main |
|---|------|----------------------|------|-----------|-------------------|----------|-----------|
| 1 | a11y.yml | Lint for accessibility issues | active | 无 | pull_request（paths: `client/src/**`, `!**.md`） | workflow_dispatch | 否 |
| 2 | agents-integration-tests.yml | Integration Tests | active | 无 | pull_request（branches: main/dev/dev-staging/release/*；paths） | merge_group | 否 |
| 3 | backend-review.yml | Backend Unit Tests | active | push（branches: `dev`；paths） | pull_request（paths） | merge_group, workflow_dispatch | 否（dev 过滤） |
| 4 | **build.yml** ★ | portal-image-build | active | push（branches: `main`, `feat/**`；**无路径过滤**） | 无 | workflow_dispatch | **是（必跑）** |
| 5 | cache-integration-tests.yml | Cache Integration Tests | active | 无 | pull_request（branches: main/dev/dev-staging/release/*；paths） | merge_group | 否 |
| 6 | change-quality.yml | Change Quality | active | 无 | pull_request（paths） | merge_group, issue_comment, workflow_dispatch | 否 |
| 7 | channel-gateway.yml | Channel Gateway | active | push（branches: `dev`；paths） | pull_request（paths） | workflow_dispatch | 否（dev 过滤） |
| 8 | client.yml | Publish `@librechat/client` to NPM | active | push（branches: `main`；path: `packages/client/package.json`） | 无 | workflow_dispatch | **是（条件：client package.json 变更）** |
| 9 | codegraph-e2e-vote-gate.yml | Codegraph E2E Vote Gate | active | push（branches: `dev`；paths） | 无 | schedule（cron `17 * * * *`，每小时） | 否（dev 过滤） |
| 10 | codegraph-e2e-votes.yml | Codegraph E2E Votes | active | push（branches: `dev`；paths） | 无 | workflow_dispatch | 否（dev 过滤） |
| 11 | codegraph-select.yml | Codegraph Select (observe) | active | 无 | pull_request（types: opened/synchronize/reopened） | 无 | 否 |
| 12 | data-provider.yml | Publish `librechat-data-provider` to NPM | active | push（branches: `main`；path: `packages/data-provider/package.json`） | 无 | workflow_dispatch | **是（条件：data-provider package.json 变更）** |
| 13 | data-schemas.yml | Publish `@librechat/data-schemas` to NPM | active | push（branches: `main`；path: `packages/data-schemas/package.json`） | 无 | workflow_dispatch | **是（条件：data-schemas package.json 变更）** |
| 14 | dev-branch-images.yml | Docker Dev Branch Images Build | active | push（branches: `dev`；paths） | 无 | workflow_dispatch | 否（dev 过滤） |
| 15 | dev-images.yml | Docker Dev Images Build | active | push（branches: `main`；paths: `api/**`,`client/**`,`config/**`,`skill/**`,`packages/**`,`package.json`,`package-lock.json`,`Dockerfile`,`Dockerfile.multi`,`.dockerignore` 等） | 无 | workflow_dispatch | **是（条件：源码树/Dockerfile 变更）** |
| 16 | dev-staging-images.yml | Docker Dev Staging Images Build | active | 无 | 无 | workflow_dispatch | 否 |
| 17 | docker-publish.yml | Reusable Docker Publish | active | 无（`workflow_call` 可复用，不直接被事件触发） | 无 | workflow_call | 否 |
| 18 | docker-smoke.yml | Docker Build Smoke Tests | active | 无 | pull_request（paths） | workflow_dispatch | 否 |
| 19 | favorites-quality.yml | Database Contract Quality | active | 无 | pull_request（branches: `dev`,`canary`；paths） | workflow_dispatch | 否 |
| 20 | frontend-review.yml | Frontend Unit Tests | active | push（branches: `dev`；paths） | pull_request（paths） | merge_group, workflow_dispatch | 否（dev 过滤） |
| 21 | frontend-windows-nightly.yml | Frontend Windows Tests | active | 无 | 无 | schedule（cron `17 3 * * *`，每日）, workflow_dispatch | 否 |
| 22 | helmcharts.yml | Build Helm Charts on Tag | active | push（**tags: `chart-*`**，非分支 push） | 无 | workflow_dispatch | 否（仅 tag） |
| 23 | langfuse-fanout.yml | Langfuse Fanout | active | 无 | pull_request（paths） | workflow_dispatch | 否 |
| 24 | lighthouse.yml | Lighthouse CI | active | 无 | pull_request（paths） | workflow_dispatch | 否 |
| 25 | locize-i18n-sync.yml | Sync Locize Translations & Create Translation PR | active | push（branches: `dev`；paths） | 无 | repository_dispatch, workflow_dispatch | 否（dev 过滤） |
| 26 | main-image-workflow.yml | Publish Latest Stable Release Images (Manual Dispatch) | active | 无 | 无 | workflow_dispatch | 否 |
| 27 | merge-gate-tests.yml | Merge Gate Tests | active | 无 | pull_request（paths: `.github/workflows/**` 等） | 无 | 否 |
| 28 | merge-gate.yml | Merge Gate | active | 无 | pull_request（无分支/路径过滤） | merge_group | 否 |
| 29 | playwright-bombadil.yml | Bombadil Property Exploration | active | 无 | pull_request（paths） | workflow_dispatch | 否 |
| 30 | playwright-mock.yml | Playwright E2E Tests | active | push（branches: `dev`；paths） | pull_request（paths） | merge_group, schedule（cron `0 5 * * *`，每日）, workflow_dispatch | 否（dev 过滤） |
| 31 | playwright-timings.yml | Playwright Shard Timings | active | push（branches: `dev`；无路径过滤） | pull_request（paths） | 无 | 否（dev 过滤） |
| 32 | pr-retarget-dev.yml | Retarget PRs to dev | active | 无 | pull_request_target（branches: `main`；types: opened/reopened/synchronize） | workflow_dispatch | 否 |
| 33 | promote-main.yml | Promote Dev to Main | active | 无 | 无 | workflow_dispatch | 否 |
| 34 | promotion-tests.yml | Main Promotion Policy Tests | active | push（branches: `dev`；paths） | pull_request（branches: `dev`；paths） | 无 | 否（dev 过滤） |
| 35 | quality-decision.yml | Quality Decision | active | 无 | pull_request_target（无分支过滤） | workflow_run | 否 |
| 36 | readme-translate.yml | Sync README Translations | active | push（branches: `dev`；paths） | pull_request（branches: `dev`；paths） | workflow_dispatch | 否（dev 过滤） |
| 37 | repository-safety.yml | Repository Safety | active | push（branches: `dev`,`main`；**无路径过滤**） | pull_request（无分支/路径过滤） | merge_group | **是（必跑）** |
| 38 | retry-docker-builds.yml | Retry Failed Docker Builds | active | 无 | 无 | workflow_run | 否 |
| 39 | static-checks.yml | Static Checks | active | 无 | pull_request（paths） | merge_group | 否 |
| 40 | sync-helm-chart-tags.yml | Sync Helm Chart Tags | active | push（branches: `main`；`paths-ignore: **.md`，无 `paths` 白名单） | pull_request（paths） | workflow_dispatch | **是（条件：非 md 文件变更）** |
| 41 | tag-images.yml | Docker Images Build on Tag | active | push（**tags: `v*`**，非分支 push） | 无 | 无 | 否（仅 tag） |
| 42 | workspace-acceptance.yml | Native Workspace Acceptance | active | 无 | pull_request（branches: `dev`；paths） | workflow_dispatch | 否 |

### 3.1 触发条件计数

- workflow 总数：**42**（上游 41 + 自有 1）；`active` **42**，`disabled` **0**。
- 可被 `pull_request` / `pull_request_target` 触发：**25** 个（其中 `pull_request_target` 2 个：`pr-retarget-dev.yml`、`quality-decision.yml`）。
- 可被 `push` 事件触发：**20** 个；其中命中 `main` 分支的 **7** 个（必跑 2 + 条件 5），`dev` 分支过滤 11 个，仅 tag 触发 2 个。
- 其他触发：`workflow_dispatch` 28，`merge_group` 9，`schedule` 3，`workflow_run` 2，`issue_comment` 1，`repository_dispatch` 1，`workflow_call` 1。

---

## 四、一次 push 到 main 实际跑几个、估算多少分钟

### 4.1 命中 main 分支 push 的 7 个 workflow 分组

**A. 必跑（无路径过滤，任何 main push 都触发）——2 个**

| workflow | 文件 | 历史实测时长（main push） | 估算（ubuntu 1×） |
|----------|------|---------------------------|-------------------|
| portal-image-build（自有，26 批新增） | `build.yml` | 415000 ms（415 s，success）；feat 分支样本 385000 ms（385 s） | 约 6.4–6.9 分钟；job `timeout-minutes: 30` |
| Repository Safety（上游） | `repository-safety.yml` | 14000 ms（14 s）、12000 ms（12 s），均 success | 约 0.2–0.25 分钟 |

**必跑小计：约 6.6–7.2 分钟。**

**B. 条件触发（路径过滤命中才跑）——5 个**

| workflow | 文件 | 命中条件 | 历史样本 | 估算与依据 |
|----------|------|----------|----------|------------|
| Sync Helm Chart Tags | `sync-helm-chart-tags.yml` | main push 且改动文件**不是** `**.md`（仅 `paths-ignore`，无 `paths` 白名单） | 144000 ms（144 s）、76000 ms（76 s），均 success | 约 1.3–2.4 分钟（本仓实测） |
| Docker Dev Images Build | `dev-images.yml` | main push 且命中 `api/**`,`client/**`,`config/**`,`skill/**`,`packages/**`,`package.json`,`package-lock.json`,`Dockerfile*`,`.dockerignore` 等路径 | 仅 1 次 96000 ms（96 s），**failure 早期中止，不代表完整构建** | **无成功样本**。复用 `docker-publish.yml`：默认 amd64+arm64 双架构、2 个镜像（`librechat-dev-api`、`librechat-dev`），单镜像构建超时 90 min；完整一轮估 **15–40 分钟**（区间依据 reusable 工作流配置，非本仓实测） |
| Publish `@librechat/client` to NPM | `client.yml` | main push 且 `packages/client/package.json` 变更 | 本仓无历史样本 | 两个 ubuntu job（pack + publish-npm，npm ci + 构建 + OIDC publish），估 **3–8 分钟/次**（无本仓实测，按同类 NPM 发布流程估算） |
| Publish `librechat-data-provider` to NPM | `data-provider.yml` | main push 且 `packages/data-provider/package.json` 变更 | 本仓无历史样本 | 同上结构，估 **3–8 分钟/次** |
| Publish `@librechat/data-schemas` to NPM | `data-schemas.yml` | main push 且 `packages/data-schemas/package.json` 变更 | 本仓无历史样本 | 同上结构，估 **3–8 分钟/次** |

**C. 不被 main 分支 push 触发——35 个**

- `dev` 分支 push 过滤（11）：`backend-review.yml`、`channel-gateway.yml`、`codegraph-e2e-vote-gate.yml`、`codegraph-e2e-votes.yml`、`dev-branch-images.yml`、`frontend-review.yml`、`locize-i18n-sync.yml`、`playwright-mock.yml`、`playwright-timings.yml`、`promotion-tests.yml`、`readme-translate.yml`。
- 仅 tag 推送（2）：`helmcharts.yml`（tag `chart-*`）、`tag-images.yml`（tag `v*`）。
- 仅 PR / 仅定时 / 仅手动 / 复用 / 事件链接触发（22）：见第三节明细表"push→main = 否"各行。

### 4.2 分场景分钟估算（私有仓额度口径，ubuntu runner 1× 计费）

| 场景 | 命中 workflow | 估算分钟数 | 依据 |
|------|---------------|------------|------|
| A. 纯文档（仅 `**.md`）push main | portal-image-build + Repository Safety；`sync-helm-chart-tags` 被 `**.md` 忽略排除；其余路径过滤不命中 | **约 6.6–7.2 分钟** | 两项必跑均有 main push 实测时长 |
| B. 普通源码 push（非 md、无 package.json 版本 bump），未命中镜像构建路径 | 必跑 2 + Sync Helm Chart Tags | **约 7.9–9.6 分钟** | 实测：portal 6.4–6.9 + safety 0.2–0.25 + helm sync 1.3–2.4 |
| B'. 普通源码 push，命中 `dev-images.yml` 源码/Dockerfile 路径 | B + Docker Dev Images Build | **约 22.9–49.6 分钟** | dev-images 完整构建 15–40 分钟为无样本区间估算，见 4.1-B |
| C. 版本发布 push（含一个或多个 `package.json` 版本 bump） | B（或 B'）+ 命中的 NPM publish（client / data-provider / data-schemas，3–8 分钟/个） | 不含镜像构建 **约 16.9–33.6 分钟**；含镜像构建 **约 31.9–73.6 分钟** | NPM 发布项无本仓样本，按两 job ubuntu 流程估算 |

> 估算口径说明：以上为墙钟 `run_duration_ms` 折算；私有仓 Actions 分钟计入 2000 分钟/月免费额度。push→main 候选 workflow 的 runner 均为 `ubuntu-latest`（`dev-images` 复用的 ARM 构建为 `ubuntu-24.04-arm`），按 ubuntu 系数 1× 计；本仓 push 候选中无 Windows/macOS runner。API 的 `/timing` 计费分项（billable UBUNTU/MACOS/WINDOWS）本次返回均为 0，未取到按 runner 拆分的计费分钟，故分钟数为墙钟区间，未做计费系数二次折算。

### 4.3 与 push 无关、但会持续消耗额度的后台触发

以下 3 个 `schedule` workflow 在默认分支 main 上定时运行，与 push 无关，单列提示：

- `codegraph-e2e-vote-gate.yml`：cron `17 * * * *`（每小时一次，ubuntu）。
- `playwright-mock.yml`：cron `0 5 * * *`（每日 05:00，ubuntu，E2E 多 shard）。
- `frontend-windows-nightly.yml`：cron `17 3 * * *`（每日 03:17，含 `windows-latest` job，Windows 计费系数 2×）。

---

## 五、26 批新增 `build.yml` 触发记录（只记录，不改；改动属 B27-I06）

- 路径：`.github/workflows/build.yml`；API name：`portal-image-build`；状态：`active`。
- `on:` 段原文：

  ```yaml
  on:
    push:
      branches:
        - main
        - 'feat/**'
    workflow_dispatch:
  ```

- 判定：**会被 push 到 main 触发**（分支命中 `main`，且无 `paths`/`paths-ignore` 过滤，任何 main push 都跑）；同时命中 `feat/**` 特性分支 push。无 `pull_request` 触发。
- 历史样本：main push 1 次 success（415000 ms），`feat/26-ci-actions` push 1 次 success（385000 ms）。
- 本次核查**未修改**该文件；其触发收窄、前缀改名等调整归 B27-I06 范围。

---

## 六、新增 workflow 命名与路径约定建议

基于本次现状（上游文件沿用 LibreChat 上游原名，自有新增仅 `build.yml` 一例），后续 DSH 自有 workflow 建议统一：

1. **路径**：一律放在 `.github/workflows/` 下，不新建子目录。
2. **文件名前缀**：统一 `dsh-` 前缀，例如 `dsh-portal-image-build.yml`；workflow `name:` 字段同样以 `dsh-` 开头（如 `dsh-portal-image-build`）。前缀即归属标识，便于按文件名批量审计、过滤与后续停用。
3. **触发收口**：`on.push.branches` 显式列白名单分支（只列实际需要的，如 `main`、`feat/**`）；能加 `paths` / `paths-ignore` 就加，避免无过滤的宽口径 push；不需要 PR 触发就不要写 `pull_request`。
4. **与上游隔离**：自有 workflow 不复用上游文件名；上游 workflow 保持原名原样，需要停用时另开 issue 给出清单，不在业务改动里顺手删改。

**现状缺口**：26 批新增的 `build.yml`（name `portal-image-build`）当前未带 `dsh-` 前缀。按本 issue 禁碰 workflow 文件的约束，存量改名不在本次执行，建议随 B27-I06 流水线调整一并处理或另开 issue。

---

## 七、边界与未决项

- 本 issue 为**只核查、只记录**：未 PATCH 任何 workflow 的 `state`，未启用/停用 workflow，未改 `.github` 下任何文件，未改仓库设置，未手动触发任何 run。
- 触发判定基于本地只读副本 `on:` 段与 API `state` 取交集；本地副本 sha 与远端 main 一致（`8d7821dc`）。
- `dev-images.yml` 与 3 个 NPM 发布 workflow 在本仓**无成功历史样本**，其分钟数为按 reusable 配置/同类流程给出的区间估算，已在 4.1-B 标注；待有真实成功 run 后应以实测时长回填。
- 上游 41 个 workflow 当前全部 `active`。若后续需要为省额度停用上游 workflow，应另开 issue 附清单，不在本 issue 范围内操作。

## 八、回滚方式

纯文档变更：本 issue 仅新增 `docs/evidence/27-上游workflow状态.md` 一个文件。回滚删除该文件即可，无配置、无脚本、无 workflow 改动需要还原。
