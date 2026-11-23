# DSH 产品化重构（Phase 0 工程骨架）

DSH 只做 **headless 引擎**（Engine-as-a-Service）；门户与会话层 **二开 LibreChat（MIT）**；自研核心收窄为
**引擎适配器 / 调度器 / 四库网关 / 任务中心**；全栈 Node 24 + TypeScript。

```
调用链：
LibreChat（门户/会话/RBAC）
        │  custom endpoint（OpenAI 兼容）
        ▼
platform-core（自研核心服务：适配器 + 调度器 + 四库网关 + 任务中心）
        │  @dsh/shared 的 EngineAdapter（五类原语）
        ▼
DSH headless 引擎（暖池实例 / 会话 Pod）
```

## 仓库结构

```
config/               配置基线：base.yaml + <env>.yaml + <env>.env（同一代码，只换配置）
packages/shared/      引擎适配器契约 v0 + OpenAI 兼容 facade + mock 引擎
packages/platform-core/  NestJS 11 自研核心服务，暴露 /v1（OpenAI facade）与 /healthz
packages/portal/      LibreChat 二开落点（占位，源码在 portal/librechat）
packages/desktop/     Electron 33 占位壳
```

## 环境要求

- Node 22（本机 v22.23.2 已验证），pnpm 9
- 依赖与构建产物统一落 D 盘（`.npmrc` 已配置 store-dir）

## 常用命令

```powershell
pnpm install          # 安装依赖
pnpm lint             # 全仓 lint
pnpm test             # 全仓单测（vitest）
pnpm build            # 全仓编译
pnpm verify           # lint + test + build 三件套
```

## 跑起来（local）

```powershell
# 1) 编译
pnpm build
# 2) 以 local 覆盖层启动（默认 DSH_ENV=local）
node packages/platform-core/dist/main.js
# 3) 冒烟
curl http://127.0.0.1:3100/healthz
curl http://127.0.0.1:3100/v1/models
curl -N -X POST http://127.0.0.1:3100/v1/chat/completions -H "content-type: application/json" -d '{"model":"dsh-default","messages":[{"role":"user","content":"你好"}],"stream":true}'
```

## 配置分层（硬约束：环境差异零代码改动）

优先级：`环境变量` > `config/<env>.yaml` > `config/base.yaml`

- `base.yaml`：结构、默认值、模型清单，**不含任何环境专属地址**
- `local.yaml` / `test.yaml` / `prod.yaml`：只写差异键（深合并，数组整体替换）
- `*.env`：`DSH__<SECTION>__<KEY>=value` 形式的最高优先级覆盖，容器/部署时注入
- 环境选择：`DSH_ENV=local|test|prod`；配置目录：`DSH_CONFIG_DIR`（默认为仓库 `config/`）

## Phase 0 验证结论索引

- 技术验证报告：`Phase0-技术验证报告.md`
- 引擎契约草案：`docs/engine-adapter-contract-v0.md`
- dsh-api 差距对照：`docs/dsh-api-gap-analysis.md`
- LibreChat 跑通记录：`docs/librechat-local-run.md`
- 调度 PoC / ARM64：`scripts/k8s/`、`docs/arm64-build.md`
