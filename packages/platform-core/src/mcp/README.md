# mcp · MCP 令牌与声明服务（M2.3）

## 令牌模型（`tokens.ts`）

- **主令牌** `MainTokenService`：`issue(userId)` 返回 `{ tokenId, plaintext }`；库存只存 `hash + salt`（scrypt），明文只在签发时返回一次；`verify(plaintext)` 恒定时间比对；`revoke(tokenId)`；`list()` 导出不含明文/hash/salt。
- **派生令牌** `DerivedTokenService`：按 `{ pluginId, sessionId }` 签发，scope 限 `server + allowedTools`；`expiresAt` TTL 跟会话；`rotate(tokenId, ttlMs)` 签发新令牌并吊销旧令牌（`rotatedFrom` 指向旧令牌）；`revoke`；`auditExport()` 不含明文/hash/salt。

## 插件声明（`fragment.ts`）

- `McpFragment`：`endpoint / tokenRef / allowedTools / lazy / timeout`；`SignedFragment` 带 `pluginId + signature`。
- 验签：`FragmentVerifier`（默认 `HmacFragmentVerifier`，HMAC-SHA256，规范化 JSON 签名）；验签失败拒绝生效。
- 白名单：`endpoint` 必须在平台预置 MCPHub 白名单；`tokenRef` 必须命中预置命名空间前缀；`allowedTools` 非空且无空串。

## 三级工具交集（`tool-intersection.ts`）

`intersectTools(platformAllow, pluginDeclared, tokenAuthorized)` = 平台允许集 ∩ 插件声明集 ∩ 令牌授权集；`allowed` 排序输出，`excluded` 为出现在并集但未进交集的工具。

## 审计（`audit.ts`）

- principal = `{ user_id, plugin_id, token_id }`；`plugin_id / token_id` 可 null（平台级动作）。
- 不落令牌明文；`containsPlaintext(secret)` 供测试扫描导出文本。

## 配置接入点（键名待主线统一接线）

- `mcp.fragment.hmacSecret`
- `mcp.endpointWhitelist[]`
- `mcp.tokenRefNamespaceWhitelist[]`
- `mcp.derivedTokenTtlMs`（会话绑定缺省 TTL）
