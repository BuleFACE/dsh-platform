# BLK-8 / IMP-14 / IMP-15 / IMP-16 修复回执（platform-core mcp 线）

> 合流后补记（2026-11-23，主控）：本回执为 mcp 线当时的线内快照。合流后 `McpModule` 已注册进
> `AppModule`；`gateway/demo-flow.test.ts` 已按新 canonical 迁移；`McpAuditLog` 直传 `record()` 入口已删除，
> 审计统一走 `recordVerified`。最终全量 `platform-core` 为 231 passed / 7 skipped / 0 failed。

日期：2026-11-23　分支：main　范围：仅 `packages/platform-core/src/mcp/**` 与本目录探针 / 文档；未改 `mcp/audit.ts`、`config.loader.ts`、`app.module.ts`、fourlib、gateway、archive、session、facade、engine、scheduler、portal/librechat、dsh-plugin-agent-memory；未 git commit / push；未连生产 192.168.11.x。

## 1. 结论汇总

| 编号 | 级别 | 状态 | 修复要点 |
|---|---|---|---|
| BLK-8 | 阻断 | **已修复** | 片段模型补 `nonce / expiresAt / principal`，三者纳入 HMAC 规范化串；验签链覆盖时效、主体绑定、nonce 一次性消费；旧格式片段拒绝不降级；nonce 文件持久化，重启 / 跨会话不可重放 |
| IMP-14 | 重要 | **已修复** | 派生令牌 `issue` 校验空 `userId`、空 / 含空串 `allowedTools`、`mainTokenId` 反查存在且未吊销、派生 `userId` 与主令牌主体一致 |
| IMP-15 | 重要 | **已修复** | 派生令牌 `verify` 联动主令牌状态；主令牌吊销 / 记录缺失后派生令牌立即失效 |
| IMP-16 | 重要 | **已修复** | tokenRef 按 `:` 命名空间**段边界**逐段匹配；拒绝空前缀、空段、`.` / `..` 段、`/`、`\` 穿越字符；句柄段白名单 `[A-Za-z0-9_-]` |

## 2. 签名规范化串（canonical）

`HmacFragmentVerifier.sign/verify` 对以下 JSON 做 HMAC-SHA256（`fragment.ts:60-72`）：

```json
{
  "pluginId": "<签发插件>",
  "endpoint": "...",
  "tokenRef": "...",
  "allowedTools": ["<排序后工具集>"],
  "lazy": true,
  "timeout": 5000,
  "nonce": "<一次性随机数>",
  "expiresAt": 1732...,
  "principal": "<绑定 userId>"
}
```

- `allowedTools` 仍先排序再入串（顺序差异不改变签名语义，基线设计保留）；
- `nonce` / `expiresAt` / `principal` 任一项被篡改，`verify-after-tamper=false`，服务层以 `signature — fragment 验签失败，拒绝生效` 拒绝（green.log `[BLK-8.6]`）；
- 比对为恒定时间（`timingSafeEqual`），签名串非法长度直接拒绝。

## 3. nonce 存储选型

| 项 | 选型 |
|---|---|
| 接口 | `NonceStore.consume(nonce, expiresAt)` 首次 `true`、已用过 `false`；`has(nonce)` 只读查询（`nonce-store.ts:9-13`） |
| 实现 | `FileNonceStore`：JSON 文件持久化，内存 `Map` 仅为缓存，**文件为准**（`nonce-store.ts:29-104`） |
| 持久化内容 | `{ records: [{ nonce, expiresAt, consumedAt }] }`；落盘先写 `<file>.tmp` 再 `renameSync` 原子改名，避免半截 JSON（`nonce-store.ts:77-101`） |
| 路径注入 | 文件路径由工厂解析为 `<stateRoot>/mcp/fragment-nonces.json`；`stateRoot` 取 `config.archive.stateRoot`（`mcp-factory.ts:24-30`），模块内**不硬编码绝对路径**，不新增 mcp 配置键 |
| 重启不可重放 | 新实例从同一文件重建库存：已消费 nonce 仍返回 `false`（`mcp-nonce-store.test.ts` 重启用例；green.log `[BLK-8.4]`） |
| 过期清理 | 加载与落盘时惰性剔除 `expiresAt <= now` 的记录，库存不随时间单调上涨 |
| 选型理由 | 评审硬要求禁止裸内存 Map 作为唯一证明；本地文件持久化满足段 1 离线内网形态，段 2 随状态库迁移 PG（契约 §9.7 遗留已注明） |

## 4. TTL / 时效窗口

- **片段时效**：`expiresAt` 为 epoch ms，签发时写入片段并参与签名；`validate` 判定 `Date.now() > expiresAt` 即拒绝，reason 含两端时间戳（`fragment.ts:150-156`；green.log `[BLK-8.5]`）。时钟可注入（`McpFragmentServiceOptions.now`）供测试。
- **派生令牌 TTL**：沿用现有 `mcp.derivedTokenTtlMs`，未新增配置键；`expiresAt = 签发时刻 + ttlMs`，过期 `verify` 返回 `null`。
- **nonce 记录寿命**：随对应片段 `expiresAt` 失效，不独立设置 TTL。

## 5. 主体绑定

- 片段 `principal`（userId）入模型、入 HMAC；`validate(signed, expectedPrincipal?)` 在验签 / 时效通过后比对，不一致抛 `principal — principal 不一致: fragment=<x> expected=<y>`（`fragment.ts:158-162`；green.log `[BLK-8.3]`）。
- 派生令牌签发时反查主令牌：派生 `userId` 必须与主令牌 `userId` 一致，否则拒绝（`tokens.ts:169-174`）；主令牌记录经 `MainTokenService.getActive` 暴露为 `MainTokenLookup` 端口（`tokens.ts:58-62,101-106`）。

## 6. 改动文件清单（file:line）

### 新增

| 文件 | 职责 |
|---|---|
| `packages/platform-core/src/mcp/nonce-store.ts`（107 行） | `NonceStore` 端口 + `FileNonceStore` 文件持久化；加载 / 消费 / 原子落盘 / 过期清理 |
| `packages/platform-core/src/mcp/mcp.module.ts`（37 行） | NestJS 装配；合流后已注册进 `app.module.ts`，与 `GatewayModule` 并列 |
| `packages/platform-core/src/mcp/mcp-nonce-store.test.ts`（新） | nonce 消费、重启持久化、过期清理、落盘读回 4 例 |
| `_probe/phase2/blockers/mcp/red.probe.test.ts` | 修复前基线红探针（只读源码） |
| `_probe/phase2/blockers/mcp/green.probe.test.ts` | 修复后绿探针（真实 `McpFragmentService` + `FileNonceStore`） |

### 修改

| 文件 | 关键改动（line） |
|---|---|
| `packages/platform-core/src/mcp/fragment.ts`（190 行） | 模型字段 `nonce:32 / expiresAt:34 / principal:36`；canonical 覆盖 `:68-70`；`tokenRefInNamespace` 段边界 `:96-110`；服务构造注入 nonce 库存 `:118-125`；校验链：旧格式拒绝 `:135-143` → 验签 `:145-148` → 时效 `:150-156` → 主体绑定 `:158-162` → endpoint `:164-166` → tokenRef `:168-173` → allowedTools `:175-181` → nonce 消费 `:183-186` |
| `packages/platform-core/src/mcp/tokens.ts`（257 行） | `MainTokenLookup` 端口 `:58-62`；`MainTokenService.getActive` `:101-106`；派生构造注入反查 `:153`；issue 校验链 `:156-174`；verify 主令牌联动 `:207` |
| `packages/platform-core/src/mcp/mcp-factory.ts`（55 行） | `createNonceStore(stateRoot)` `:24-30`；`createFragmentService(mcp, stateRoot)` `:32-40`；`createMcpTokenServices` 主令牌注入派生 `:48-54` |
| `packages/platform-core/src/mcp/README.md` | 新校验链、nonce 存储、主体绑定、tokenRef 边界、装配与兼容说明 |
| `docs/engine-adapter-contract-v0.md` | §9.1 签发 / 联动校验；§9.3 字段表 + 验签 / 策略 / 兼容口径；§9.6 nonce 路径复用 `archive.stateRoot`；§9.7 落地与遗留口径 |
| 既有测试 | `mcp-fragment.test.ts` 21 例、`mcp-tokens.test.ts` 10 例、`mcp-factory.test.ts` 3 例、`mcp-audit.test.ts` 2 例（补主令牌注入） |

## 7. 测试计数与运行环境

- 运行时：`D:\DoubaoRepo\tools\node-v24.11.0-win-x64\node.exe`（v24.11.0）；未使用系统 Node22 出结论；`TMP/TEMP` 指向 `.tmp\blockers-mcp`。
- mcp 套件：**6 个测试文件 / 42 例全部通过**（基线为 5 文件 / 18 例）。明细：

| 测试文件 | 例数 |
|---|---|
| `mcp-fragment.test.ts` | 21 |
| `mcp-tokens.test.ts` | 10 |
| `mcp-nonce-store.test.ts`（新增） | 4 |
| `mcp-factory.test.ts` | 3 |
| `mcp-audit.test.ts` | 2 |
| `mcp-intersection.test.ts` | 2 |

- Lint：`eslint packages/platform-core/src/mcp --max-warnings=0` 通过（exit 0）。
- 类型检查：mcp 目录无 tsc 错误；仓内 fourlib / gateway 既有 4 处类型错误为存量问题，与本次改动无关（未触碰那些文件）。

### 全量 platform-core（root=`packages/platform-core`）结果

- **合流后最终：231 passed / 7 skipped / 0 failed**（`platform-core-final3.txt`）。
- 线内快照曾出现 `gateway/demo-flow.test.ts` 1 例失败（旧片段 fixture 缺 nonce/expiresAt/principal）；合流后该 fixture 已迁移到新 canonical + `FileNonceStore`，失败消失，未放宽 MCP 校验。
- 7 skipped = 真 PG 6 例（缺 `DSH_E2E_PG_URL`）+ MinIO 1 例（缺 `DSH_E2E_MINIO`），均因外部依赖缺失而显式跳过，不是失败。

## 8. 红绿证据链

### 红（修复前基线，`red.log`）

探针：`red.probe.test.ts`；日志：`_probe/phase2/blockers/mcp/red.log`。

- `[BLK-8.a]` 片段现有字段仅 `allowedTools, endpoint, lazy, timeout, tokenRef`；缺失 `nonce, expiresAt, principal`；
- `[BLK-8.b]` 同一 `SignedFragment` 连续两次 `validate`：`#1=PASS #2=PASS`，无一次性消费；
- `[IMP-14]` 空 userId + 空 allowedTools + 不存在 mainTokenId：`threw=false`，仍签发 `dt-...`；
- `[IMP-15]` 主令牌吊销后派生令牌 `stillValid=true`；
- `[IMP-16.a]` 空前缀 `startsWith('')` 恒真，任意 tokenRef 放行；`[IMP-16.b]` `mcp:hub:../../env/RAW` 穿越串通过。

### 绿（修复后，`green.log`）

探针：`green.probe.test.ts`；日志：`_probe/phase2/blockers/mcp/green.log`。

| 场景 | 结果 / reason |
|---|---|
| 同一片段二次 validate | 首次 PASS；第二次 `nonce — nonce 已使用，片段重放被拒绝` |
| 跨 principal 重放 | `principal — principal 不一致: fragment=u1 expected=u2` |
| 跨会话 / 重启重放 | 新实例从同一 nonce 文件重建，`nonce — nonce 已使用，片段重放被拒绝` |
| 过期片段 | `expiresAt — fragment 已过期（expiresAt=…，now=…）` |
| 篡改 nonce / expiresAt / principal | 三项均 `verify-after-tamper=false`，`signature — fragment 验签失败，拒绝生效` |
| IMP-14 空 userId | `userId — userId 不能为空` |
| IMP-14 空 allowedTools | `allowedTools — allowedTools 必须为非空数组` |
| IMP-14 mainTokenId 不存在 | `mainTokenId — mainTokenId 不存在或已吊销` |
| IMP-15 主令牌吊销 | 派生 `verify` 返回 `null`（联动失效） |
| IMP-16 空前缀 | `tokenRef — tokenRef 不在预置命名空间或段边界非法: env:RAW_SECRET` |
| IMP-16 前缀穿越 | `tokenRef — tokenRef 不在预置命名空间或段边界非法: mcp:hub:../../env/RAW` |

### 套件日志

- `_probe/phase2/blockers/mcp/mcp-tests-node24.log`：Node24 vitest 42 例通过原始输出。

## 9. 契约 / 文档同步

- `docs/engine-adapter-contract-v0.md`：
  - §9.1 派生令牌签发校验项与主令牌吊销联动；
  - §9.3 片段字段表补 `nonce / expiresAt / principal`；验签 canonical 覆盖三字段；策略校验补时效 / 主体 / nonce 一次性消费 / tokenRef 段边界；明确旧格式片段**必须拒绝、不允许降级**；
  - §9.6 nonce 持久化路径复用 `archive.stateRoot`，无新增配置键；
  - §9.7 段 1 落地口径与段 2 PG 持久化遗留。
- `packages/platform-core/src/mcp/README.md`：同步新模型、校验链、nonce 存储、装配边界与兼容说明。

## 10. 残余风险与跨线跟进

1. **gateway 演示 fixture（已闭环）**：`src/gateway/demo-flow.test.ts` 已由合流侧补 `nonce/expiresAt/principal`、按新 canonical 签名并注入 `NonceStore`，该 1 例已通过。
2. **nonce / 令牌库存持久化**：段 1 为本地文件 / 内存实现；段 2 随状态库迁移 PG（契约 §9.7 已列遗留）。
3. **会话销毁批量清理**：session → 派生令牌批量吊销联动仍属段 2 遗留（本次仅补单令牌 verify 联动）。
4. **`FileNonceStore` 损坏文件容错**：库存文件 JSON 损坏时按空库存加载（不抛错阻断启动）；物理隔离内网下建议段 2 迁移 PG 后由库约束兜底。
