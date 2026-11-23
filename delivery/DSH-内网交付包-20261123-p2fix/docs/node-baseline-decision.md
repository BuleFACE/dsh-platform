# Node 版本基线决策（Phase 1 · 前置 A1）

- 决策日期：2026-11-22
- 决策结论：**升级到 Node 24 LTS 并全栈统一，基线 `>=24 <25`**
- 状态：已落地（本机工具链、根 `engines`、自研 Dockerfile 默认基础镜像）

## 1. 背景

Phase 0 在本机 Node `v22.23.2` 下安装 LibreChat 依赖时出现 EBADENGINE 警告（原文证据见 `_probe/librechat-npm-ci-2.log`）：

```
npm warn EBADENGINE Unsupported engine {
npm warn EBADENGINE   package: '@librechat/agents@4.2.12',
npm warn EBADENGINE   required: { node: '>=24.0.0' },
npm warn EBADENGINE   current: { node: 'v22.23.2', npm: '10.9.8' }
npm warn EBADENGINE }
npm warn EBADENGINE Unsupported engine {
npm warn EBADENGINE   package: '@librechat/channel-gateway@0.1.0',
npm warn EBADENGINE   required: { node: '>=24' },
npm warn EBADENGINE   current: { node: 'v22.23.2', npm: '10.9.8' }
npm warn EBADENGINE }
```

上游 LibreChat 基准版本 `v0.8.9`（`librechat.yaml` 版本字段 1.3.19）的 CI 与 `.nvmrc` 均锁定 Node `24.22.3`；其 `packages/channel-gateway/Dockerfile` 基础镜像亦为 `node:24.22.3-alpine`。

## 2. 三个备选选项与取舍

| 选项 | 内容 | 取舍 |
|---|---|---|
| ① 升 Node 24 LTS 并统一（**采纳**） | 本机工具链、根 `engines`、自研 Dockerfile 默认基础镜像统一到 Node 24 系列 | 与上游测试矩阵一致；一次性消除 EBADENGINE；自研代码对 22/24 无语法差异，迁移成本低 |
| ② 锁 LibreChat 更低 tag | 回退到不含 channel-gateway、不要求 ≥24 的旧版本 | 放弃上游新特性；fork 长期维护与安全更新成本高，否决 |
| ③ 受控例外（Node 22 + `--engine-strict=false`） | 保留 22 基线，容忍引擎警告 | 运行时行为与上游测试矩阵不一致；警告会持续掩盖真实引擎问题，否决 |

## 3. 采纳理由

1. **硬要求在上游两个包内已写明**：`@librechat/agents@4.2.12` 要求 `node >=24.0.0`，`@librechat/channel-gateway@0.1.0` 要求 `node >=24`。这是依赖侧的硬性声明，长期对抗（锁版本 / 忽略警告）成本高于一次性升级。
2. **自研代码无版本绑定**：monorepo 自研包（`@dsh/shared`、`@dsh/platform-core`、`@dsh/desktop`）使用 NestJS 11、TypeScript 5.6、CommonJS，未使用 Node 22/24 之间有差异的 API；在 24 下编译与运行与 22 行为一致。
3. **与上游对齐降低后续维护成本**：门户侧依赖、Dockerfile、CI 脚本直接复用上游 Node 24 基线，避免双版本并存。

## 4. 落地改动（本线段落最小改动）

| 位置 | 改动 |
|---|---|
| 本机工具链 | 解压 Node `v24.22.3`（npm `11.19.1`）到 `D:\DoubaoRepo\tools\node24\node-v24.22.3-win-x64\`；未改动系统 PATH/系统级安装，会话内通过把该目录前置到 `$env:Path` 使用 |
| 根 `package.json` | `engines.node` 由 `">=22 <23"` 改为 `">=24 <25"`（`engines.pnpm` 不变） |
| `packages/platform-core/Dockerfile` | 三段 `ARG NODE_IMAGE` 默认值由 `node:22-alpine` 改为 `node:24-alpine`；镜像仍可经 `--build-arg NODE_IMAGE=<私有仓库镜像>` 覆盖，参数化方式不变 |
| `packages/portal/librechat/.nvmrc` | 上游既有 `24.22.3`，与本次决策一致，未改动 |

> 说明：根 devDependencies 的 `@types/node` 暂为 `^22.7.5`，不影响 24 下运行；后续随依赖升级同步到 `^24` 类型声明即可，本阶段不做无关升级。

## 5. 影响面

- **门户线（LibreChat）**：必须在 Node 24 下安装依赖与启动，否则上述两个包为引擎警告状态，运行时行为未被上游矩阵覆盖。
- **其他自研线（适配器 / 调度器 / 引擎镜像）**：本阶段代码在 Node 24 下构建；若某台机器暂只装了 Node 22，`pnpm install` 阶段会出现 engines 警告但**不阻塞构建**（npm/pnpm 默认不强制 engine-strict）。新提交代码不得以 Node 22 独有行为为前提。
- **镜像构建**：默认基础镜像切到 `node:24-alpine`；内网/离线场景由 `NODE_IMAGE` 构建参数指向私有 Harbor 中同名 Node 24 镜像，代码零改动。

## 6. 回退方式

如需退回 Node 22 基线（不推荐）：

1. 根 `package.json`：`engines.node` 改回 `">=22 <23"`。
2. `packages/platform-core/Dockerfile`：三段 `ARG NODE_IMAGE` 默认值改回 `node:22-alpine`。
3. 本机移除会话内 Node 24 目录前置即可，系统未做全局改动。
4. 回退后门户线重新适用"受控例外"选项③：需接受两个上游包的 EBADENGINE 警告与未覆盖的运行时风险。

自研代码中未引入任何 Node 24 专有语法或 API，回退不涉及代码还原。

## 7. 证据索引

| 证据 | 路径 |
|---|---|
| 本机 Node 24 版本输出（`node -v` / `npm -v`） | `_probe/phase1/librechat/node24-version.txt` |
| Phase 0 EBADENGINE 原始日志 | `_probe/librechat-npm-ci-2.log`（agents / channel-gateway 两段） |
| 上游 `.nvmrc` | `packages/portal/librechat/.nvmrc`（`24.22.3`） |
| 上游 channel-gateway Dockerfile 基础镜像 | `packages/portal/librechat/packages/channel-gateway/Dockerfile`（`node:24.22.3-alpine`） |
