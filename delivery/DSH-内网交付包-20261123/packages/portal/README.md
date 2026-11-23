# portal（LibreChat 二开，占位）

本目录是**门户层**的落点：LibreChat（MIT）fork 后的源码与二开补丁都放这里。

## 现状（Phase 0）

- 目录占位，LibreChat 源码在 Phase 0 任务四中克隆到 `packages/portal/librechat/`（已加入 `.gitignore`，独立仓库管理，避免与本 monorepo 的提交历史混在一起）。
- 本目录不含可执行代码，因此不参与 `pnpm -r lint/test/build`。

## 约定

1. **上游同步策略**：fork 保留 `upstream` remote，二开改动尽量集中在：
   - `librechat.yaml`（配置层，不改代码即可切换模型/端点）
   - 少量基于 hook / 插件 / 中间件的扩展点
   - 自研 `platform-core` 以 OpenAI 兼容端点接入，避免直接改 LibreChat 的对话内核
2. **二开面收敛**：SSO、审批 gate（申请开通 Agent/模型权限）、ACL（项目/部门可见范围）优先走“网关 + 配置”，不侵入上游前端。
3. **禁止**在 LibreChat 源码里硬编码内网地址与端口，全部经 `librechat.yaml` / 环境变量注入。

## 与其它包的关系

- `portal` 的 custom endpoint → `platform-core` 的 `/v1`（OpenAI facade）→ `@dsh/shared` 的 `EngineAdapter` → DSH headless 引擎。
- 门户自身的多用户体系（RBAC / 管理面板 / Agent 市场）由 LibreChat 原生能力承担，平台不重复实现。
