# 07 · 联调 checklist

分两张：**对方接入前自查（C）** 与 **我方验收（A）**。每条都写「怎么判、不对怎么办」。全部通过才进入正式对接。

## 7.1 对方接入前自查（6 条）

### C-1 两套凭据不混用

- 怎么判：`POST /internal/sessions` 带 `X-Internal-Token`；`POST /v1/chat/completions` 带 `Authorization: Bearer`。两者都返回非 401。
- 不对怎么办：401 `UNAUTHORIZED` 先查「头名字对不对」，再查「令牌值是不是另一个域的」（见 `05-错误码表.md` §5.1）。

### C-2 开会话拿到 `ready`

- 怎么判：`POST /internal/sessions` → `201`，且 `status="ready"`、`sessionId` 非空。
- 不对怎么办：`500` 且日志 `fetch failed` → 桥地址/DNS 问题（`02-快速开始.md` §2.3.4 第 1 条）；`401` → 令牌问题。

### C-3 一轮能读到 `stream.done`

- 怎么判：`POST /internal/sessions/{id}/turns` 的 NDJSON 里**最后一行**是 `type=stream.done`，且 `finishReason` 落在 `stop|tool_calls|length|error|cancelled` 闭集内。
- 只收到 `stream.delta` 就断 → 不算通过。
- 不对怎么办：见 C-5。

### C-4 解析器按「行」不按「块」

- 怎么判：故意把网络分片边界切断（或用小 `read()` 缓冲），解析器仍能把 100 个事件逐行处理完，不出现 JSON 解析异常。
- 不对怎么办：检查是否按 `\n` 缓冲，而不是按 TCP chunk 或按 `Content-Length` 处理（本接口无 `Content-Length`，是 chunked）。

### C-5 半截流的处置

- 怎么判：连接在 `stream.done` 之前断开时，客户端把它判为 `STREAM_TRUNCATED`（或等价），**不**把已收文本当作这一轮答案，且**不自动无限重试**（重试要新开会话或换 `sessionId`）。
- 依据：本接口**不重放**事件（`06-已知限制.md` 6.7）。

### C-6 关会话与幂等

- 怎么判：`DELETE /internal/sessions/{id}` 返回 `204`；再调一次仍 `204`；关掉后再打 turn 得到行内 `SESSION_CLOSED`（而不是挂死或 5xx）。
- 不对怎么办：这是语义验收点，不通过要报缺陷，不要自己加重试补丁绕过。

## 7.2 我方验收（6 条）

### A-1 基线与镜像可核验

- 怎么判：`tag demo-2026-12-10` → commit `e0a1fa9…`；部署所用镜像按 **digest** 固定（`01-版本与范围.md` §1.2 的两个 sha256 之一），`kubectl get pod -o jsonpath='{..image}'` 与实际运行的 digest 一致。

### A-2 flag 态符合交付口径

- 怎么判：`DSH_COMMAND_BUS` 未设置（等价 off）；`GET /v1/commands/{任意id}` → `404 COMMAND_BUS_DISABLED`；`POST /v1/sessions` → `404 Cannot POST /v1/sessions`。
- 这两条**必须 404**，任何一条变成 200/202 都说明部署偏离基线。

### A-3 五组接口各留一条真实样例

- 怎么判：`03-接口清单.md` 里 3.1–3.5 每组都有一条来自**本次环境**的原始请求 + 响应（含状态码、头、body），存档进验收记录。
- 不接受「文档里有了就不再抓」。

### A-4 NDJSON 收尾判据成立

- 怎么判：正常轮次末行为 `stream.done`；人为对已关会话打 turn，末行为 `error` 且 `code=SESSION_CLOSED`。
- 两条都要有，只验正常的算半条。

### A-5 错误码与文档一致

- 怎么判：抽查 4 个：`UNAUTHORIZED`(401)、`SESSION_NOT_FOUND`(404，台账接口)、`COMMAND_BUS_DISABLED`(404)、`ENGINE_UNAVAILABLE`（断桥后 open → 500 或 turn 行内）。实际 `code` 字符串与 `05-错误码表.md` 逐字一致。

### A-6 限制清单里有现象的都复现过

- 怎么判：至少复现 `06-已知限制.md` 的 6.1 第二条（重启后老会话打 turn → `SESSION_CLOSED`）与 6.5（命令面 404）。其余条目以文档 + 代码/回执为据，标注「未逐条复验」。
- 不允许把「写进文档了」当「已验证」。

## 7.3 不通过的处置

1. **停住**，不自行绕过（不要临时开 flag、不要改清单掩盖）。
2. 记录：命令原文 + 环境标识 + 完整响应（含头）。
3. 归因到「基线缺陷 / 部署偏差 / 对接方实现」三者之一，再决定是修基线（走 `release/demo-0.1` 的 patch）还是改对接实现。
