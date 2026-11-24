# 06 · 门户接真引擎与 SSO

> 本地只验证了"镜像里的门户能开、页面 200"，还没验证"镜像里的门户能连真 platform-core"。本地那次 facade 探针返回 refused，原因是集群内 `8200` 没接口；这一步要把它坐实。

## A. 门户 → platform-core

1. **确认 8200 真的在监听**：`kubectl get svc`、`curl` 一下 scheduler `/healthz`；refused 说明 Service 端口或 Pod 端口没对上，先修这个再谈门户。
2. **portal 配 facade 地址**：镜像内门户的 `DSH_FACADE_BASEURL` 指向集群内 platform-core（优先 ClusterIP，不要用 NodePort 走回环），`DSH_FACADE_APIKEY` 与 `DSH__FACADE__APIKEY` 一致。
3. **`librechat.yaml`**：custom endpoint 的 `baseURL` 是**服务端配置**，UI 改不了；`toolCallMode: suppress`（门户环境必须 suppress，否则 LibreChat 会把 custom endpoint 的 `tool_calls` 当本地工具执行，报 `Tool "bash" not found`）。
4. **`HOST` / `DOMAIN_*`**：远程形态要改的是 LibreChat 这边，platform-core 已是 `0.0.0.0`。按实际域名/端口配 `DOMAIN_CLIENT` / `DOMAIN_SERVER`。
5. **走一轮真实会话**：登录 → 端点发现 → 一轮 chat → 四库命中 → 产物回传。记录 `conversationId` 与审计里的 actor（必须是服务端派生的 `key:xxxx`，不能是请求体里的名字）。

## B. SSO 实接

1. **按 `docs/librechat-phase1.md` §5 的字段位接**：`OPENID_*` / `OPENID_ADMIN_ROLE` / `OPENID_ROLE_SYNC_*`；本阶段只做配置位，现在要真接。
2. **关掉本地注册**或改审批制；本地测试账号（`smoke@local.dev` 这类）下线。
3. **验证三件事**：登录回跳、角色映射（管理员/普通用户各一个）、登出与会话超时。
4. **身份贯通**：门户 userId 与 platform-core facade principal 必须同一来源；`body.user` 这类客户端自报字段一律不认。

## 验收判据

- 镜像内门户能从集群内访问 platform-core，一轮会话 200，四库各命中真实数据（不是仿真）。
- `tool_calls` 不外显、不报 `Tool not found`。
- SSO 两角色登录成功，本地注册入口消失，测试账号失效。
- 审计 actor = 服务端派生值，用伪造 `body.user` 试一次必须无效。

## 回执要点

集群内 facade 地址（脱敏）、一轮会话的 `conversationId` 与耗时、SSO 两角色截图/日志、伪造身份的拒绝证据。

## 禁止

- 不改 LibreChat 上游源码（只允许配置 + 既有 facade 开关）。
- 不为跑通而在门户里放开 CORS 或关闭鉴权。
- 不把 `DSH_FACADE_APIKEY` 写进前端代码或浏览器可见处。
