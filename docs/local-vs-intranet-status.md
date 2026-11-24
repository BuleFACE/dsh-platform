# 本地/内网口径 · 项 1–12 状态表（2026-11-23）

> 口径：`docs/local-vs-intranet-scope.md`。A 类 = 代码 + 本机/测试 VM 跑通 + 可复现证据，到内网只改配置；B 类 = 只留真实端点/凭据/网关/SSO/Harbor 推拉。
> 当前工作树未 commit/push；D: 曾满盘，已恢复。

| # | 项 | 状态 | 本地验收命令 | 证据路径 | 到内网只改 |
|---|---|---|---|---|---|
| 1 | 四库契约冻结 | 完成 | 人工核对 + 项2 契约测试双向校验 | `docs/fourlib-endpoint-contract.md` | 无（内网按契约实现） |
| 2 | 四库远端适配器（knowledge/rule/param/memory） | 完成 | `vitest run packages/platform-core/src/gateway/remote-fourlib.test.ts` | `packages/platform-core/src/gateway/remote-fourlib-{client,ports}.ts`；`_probe/phase2/local-scope/item2/remote-five-cases.log` | `DSH__GATEWAY__KNOWLEDGE/RULE/PARAM__ENDPOINT/TOKEN`、`DSH__GATEWAY__MNEMON__ENDPOINT/TOKEN` |
| 3 | 本地全链仿真 | 完成 | `pnpm demo`（常驻门户）；`pnpm sim:verify`（自动冒烟） | `_probe/phase2/local-scope/item3/sim-verify.log`；`_probe/phase3/item6-e2e/demo-chat.log` | 四库/MCP/调度 endpoint 与 token |
| 4 | MCP 令牌全链 | 完成 | `vitest run --root packages/platform-core`；`vitest run --root packages/engine-bridge`；`python _probe/phase2/mcp-token-chain/scripts/vm_probe.py` | `_probe/phase2/mcp-token-chain/`（本机 270/28；VM 13 场景） | `DSH__MCP__FRAGMENT__HMACSECRET`、`DSH__MCP__ENDPOINTWHITELIST`、`DSH__MCP__TOKENREFNAMESPACEWHITELIST`、`DSH__MCP__BIND__PLATFORMTOOLALLOWLIST` |
| 5 | 工作区 out 产物回传门户 | 完成 | `pwsh -File _probe\phase3\item5-artifacts\run-item5.ps1` | `_probe/phase3/item5-artifacts/`（字节一致 + 消息挂载） | `DSH__ARCHIVE__STORE__ENDPOINT/BUCKET/ACCESSKEY/SECRETKEY`、`DSH__ARCHIVE__INTERNALTOKEN` |
| 6 | 门户端到端接线 | 完成 | `node _probe\phase3\item6-e2e\run-item6.mjs` | `_probe/phase3/item6-e2e/`（chat PASS，四库各 29，记忆 29） | 门户 `.env` 的 `DSH_FACADE_BASEURL/APIKEY`；四库/MCP 键同上 |
| 7 | 门户镜像离线供应链 | 完成（完整 api+client 镜像；离线构建/导入/镜像内健康/页面 PASS；镜像外接真实 platform-core 未验，由 `pnpm demo` 另行验证连通） | `python _probe\phase3\item7-image\real-probe\run-item7i.py` | `_probe/phase3/item7-image/real-probe/`（2.36GB 归档、ctr manifest、Pod `/health=OK`、`<title>LibreChat</title>`、30002 全程无监听） | 生产 Harbor 仅改 tag；基础镜像 `node:24-alpine` 随离线包预导入 containerd；门户 `DSH_FACADE_BASEURL` 指向 platform-core |
| 8 | xlsx CDN 依赖内部化 | 完成（xlsx 包级离线复现 + 哈希一致；全量 closure 留内网） | `node _probe\phase3\item8-offline-pnpm\hash-check.mjs`；`run-item8.mjs` | `_probe/phase3/item8-offline-pnpm/`（`install-offline.log` 成功；lock 缺口 2923 清单） | 内网 verdaccio 上架 `@oleg_tarasov/sheetjs-ce@0.20.3` 并按 lock 补齐；registry 地址 |
| 9 | 调度进阶（并发/扩缩/降冷） | 完成 | `vitest run --root packages/scheduler`；`python scripts\k8s\scheduler_autoscale_verify.py` | `_probe/phase2/scheduler/`（本机 66/66；VM 8 项 PASS；终态 2/2） | `DSH__AUTOSCALER__*`、`DSH__WARM_POOL__MIN/SIZE/MAX`、`DSH__SESSION_POD__GLOBAL_MAX_SESSIONS/QUEUE_MAX/MAX_SESSIONS_PER_USER`；Deployment `strategy: Recreate` |
| 10 | 审计 PG 生产化 | 完成 | `vitest run packages/platform-core/src/audit/audit.service.test.ts`；`python scripts\audit\pg-audit-item10-vm.py` | `_probe/phase2/local-scope/item10/audit-real-pg.log`（真 PG 分区/脱敏/保留） | `DSH__AUDIT__PG__URL/ENABLED/POOLMAX/RETENTIONDAYS/PARTITIONBYMONTH/REDACTKEYS` |
| 11 | 配置自检（非 local 缺键拒启） | 完成 | `vitest run packages/platform-core/src/config/config.loader.test.ts` | `_probe/phase2/local-scope/item10/audit-and-config.log`（47/47） | `DSH__FACADE__APIKEY`、`DSH__ENGINE__SCHEDULERTOKEN`、`DSH__ARCHIVE__INTERNALTOKEN`、`DSH__MCP__FRAGMENT__HMACSECRET`、`DSH__FOURLIB__PG__URL` |
| 12 | 桌面/本地形态（若立项） | 本地双窗口联调完成（门户 `:3080` + platform-core `:3100`）；独立打包未做 | 浏览器打开 `http://127.0.0.1:3080`；`Invoke-WebRequest http://127.0.0.1:3100/healthz` | `demo-chat.log`；门户 `HOST=0.0.0.0`，页面 `<title>LibreChat</title>` 200 | 仅门户 `.env` 的 `DSH_FACADE_BASEURL` |

## 演示

- 一条命令：`pnpm demo`（或 `node scripts/sim/run-demo.mjs`），常驻 Mongo/四库仿真/MCPHub 仿真/调度仿真/platform-core/门户。
- 打开 `http://192.168.66.12:3080`（本机）或 `http://127.0.0.1:3080`，账号 `smoke@local.dev` / `<SMOKE_PASSWORD>`（本地测试口令由未跟踪的 `*.local.env` / 门户 `.env` 提供，仓库内不保存明文）；门户已绑 `0.0.0.0`。
- 已实测一轮：`_probe/phase3/item6-e2e/demo-chat.log`，`knowledge/rule/param` 各 29、`memoryRecall` 29。
