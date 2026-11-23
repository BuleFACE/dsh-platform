# mcp · MCP 令牌与声明服务（M2.3）

## 令牌模型（`tokens.ts`）

- **主令牌** `MainTokenService`：`issue(userId)` 返回 `{ tokenId, plaintext }`；库存只存 `hash + salt`（scrypt），明文只在签发时返回一次；`verify(plaintext)` 恒定时间比对；`revoke(tokenId)`；`list()` 导出不含明文/hash/salt。实现 `MainTokenLookup` 供派生令牌联动反查。
- **派生令牌** `DerivedTokenService`：按 `{ mainTokenId, userId, pluginId, sessionId, server, allowedTools, ttlMs }` 签发，scope 限 `server + allowedTools`；`expiresAt` TTL 跟会话；`rotate(tokenId, ttlMs)` 签发新令牌并吊销旧令牌（`rotatedFrom` 指向旧令牌）；`revoke`；`auditExport()` 不含明文/hash/salt。
- **签发校验（IMP-14）**：空 `userId` / `pluginId` / `sessionId` / `server`、非正 `ttlMs`、空 `allowedTools` 或含空串项一律抛 `McpTokenError`；`mainTokenId` 必须反查到存在且未吊销的主令牌，且派生 `userId` 与主令牌主体一致。
- **吊销联动（IMP-15）**：`verify` 每次反查主令牌状态；主令牌吊销 / 记录缺失后，派生令牌立即失效，不沿用旧有效期。

## 插件声明（`fragment.ts`）

- `McpFragment`：`endpoint / tokenRef / allowedTools / lazy / timeout / nonce / expiresAt / principal`；`SignedFragment` 带 `pluginId + signature`。
- 验签：`FragmentVerifier`（默认 `HmacFragmentVerifier`，HMAC-SHA256，规范化 JSON 签名）；规范化串覆盖 `pluginId + endpoint + tokenRef + sorted(allowedTools) + lazy + timeout + nonce + expiresAt + principal`；验签失败拒绝生效。
- **校验链**（`McpFragmentService.validate(signed, expectedPrincipal?)`）：
  1. `pluginId` 非空；
  2. 模型字段完整性：缺 `nonce` / `expiresAt` / `principal` 的旧格式片段直接拒绝，**不降级**；
  3. HMAC 验签（恒定时间比对）；
  4. 时效：`Date.now() <= expiresAt`，否则拒绝；
  5. 主体绑定：`fragment.principal` 与传入的 `expectedPrincipal` 必须一致；
  6. endpoint 命中平台预置 MCPHub 白名单；
  7. tokenRef 命中预置命名空间（段边界校验，见下）；
  8. `allowedTools` 非空且无空串；
  9. nonce 一次性消费，已用过的 nonce 拒绝重放。
- **tokenRef 命名空间边界（IMP-16）**：按 `:` 分段逐段匹配；拒绝空前缀、空段、`.` / `..` 段与 `/`、`\` 穿越字符；句柄段命中白名单字符集 `[A-Za-z0-9_-]`。

## nonce 一次性存储（`nonce-store.ts`）

- `NonceStore.consume(nonce, expiresAt)`：首次返回 `true`，已用过返回 `false`。
- `FileNonceStore` 以 JSON 文件持久化（内存 Map 仅为缓存，文件为准）；进程重启 / 新实例从同一文件重建后，已消费 nonce 仍不可重放；过期记录加载与落盘时惰性清理；落盘先写临时文件再原子改名。
- 文件路径由工厂注入（`<stateRoot>/mcp/fragment-nonces.json`，`stateRoot` 现取 `archive.stateRoot`），模块内不硬编码绝对路径；不新增 mcp 配置键。

## 三级工具交集（`tool-intersection.ts`）

`intersectTools(platformAllow, pluginDeclared, tokenAuthorized)` = 平台允许集 ∩ 插件声明集 ∩ 令牌授权集；`allowed` 排序输出，`excluded` 为出现在并集但未进交集的工具。

## 审计（`audit.ts`）

- principal = `{ user_id, plugin_id, token_id }`；`plugin_id / token_id` 可 null（平台级动作）。
- 不落令牌明文；`containsPlaintext(secret)` 供测试扫描导出文本。

## 装配（`mcp-factory.ts` / `mcp.module.ts`）

- `createFragmentService(mcp, stateRoot)`：HMAC 验签 + 白名单策略 + nonce 一次性消费。
- `createMcpTokenServices(mcp)`：主令牌作为反查端口注入派生令牌，签发 / 校验双向联动。
- `McpModule` 为 NestJS 装配预留；**按评审边界未注册进 `app.module.ts`**，由最终集成阶段统一接线，避免与四库线冲突。

## 配置接入点（键名待主线统一接线）

- `mcp.fragment.hmacSecret`
- `mcp.endpointWhitelist[]`
- `mcp.tokenRefNamespaceWhitelist[]`
- `mcp.derivedTokenTtlMs`（会话绑定缺省 TTL）
- nonce 持久化路径复用 `archive.stateRoot`，无新增配置键。
