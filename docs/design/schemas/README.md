# B33 命令信封 schema（v1 生效 / v2 转正）与样例

本目录是 **G-4 门**的交付物：BD36 双层信封的冻结定义、v1 六条 / v2 三条样例与一个零依赖校验器。

> **v2 已转正（L01，2026-12-10）**：`b33-command-envelope.v2.json` 是《B33-总线契约-v2》§三 的机器可读 schema，样例在 `samples-v2/`。**刻意不放进 `samples/`**——校验器对 `samples/` 下未登记文件直接判 FAIL，放进去会当场把 CI 打红。运行时校验器仍读 v1；v2 切换归 L02（门面 platform-core）/ L03（消费 agentd）。

| 文件 | 作用 |
|---|---|
| `b33-command-envelope.v1.json` | 信封 v1 JSON Schema（draft-07），外层命令信封 + 内层 `payload.dsh` |
| `b33-command-envelope.v2.json` | 信封 v2 JSON Schema（draft-07）：必填收紧、`schemaVersion="2.0"`；含反向交互信封 `definitions` |
| `samples/envelope-valid.json` | 合法：外层齐全且带 `payload.dsh`（可 seam 回放） |
| `samples/envelope-degraded.json` | 合法但缺 `payload.dsh`：按 BD36 **显式降级**为「不可 seam 回放」 |
| `samples/envelope-invalid.json` | 应拒：`verb` 不在闭集、缺 `issuedAt`、顶层多字段、`payload.dsh.seq` 为负、`type` 与 `verb` 不一致 |
| `samples/command-turn.json` / `command-close.json` / `command-resume.json` | B33-I05 命令 verb 样例（turn / close / resume）：合法且带 `payload.dsh`；`cancel` 样例留待 I06 按需要补 |
| `samples-v2/v2-command-turn.json` / `v2-command-cancel.json` | v2 命令样例（turn / cancel）：合法、未带 `payload.dsh`，按 BD36 二分规则判 `degraded` |
| `samples-v2/v2-interaction-request.json` | 反向请求信封（`definitions.interactionRequest`，`type=interaction.request`）：不属命令信封，`issues=0` 即 `valid` |

## 两条命令跑完 v1 / v2 样例

```bash
# v1（默认 schema 与 samples/）
node scripts/ci/validate-command-envelope.mjs

# v2（samples-v2/ 独立目录）
node scripts/ci/validate-command-envelope.mjs \
  --schema docs/design/schemas/b33-command-envelope.v2.json \
  --samples docs/design/schemas/samples-v2
```

v1 输出形如：

```
PASS  envelope-degraded.json     expected=degraded got=degraded  issues=0
PASS  envelope-invalid.json      expected=invalid got=invalid  issues=5
        - /: 缺少必填字段 issuedAt
        - /verb: 取值不在闭集 ["turn","close","resume","cancel"] 内（实际 "delete"）
        - /: 不允许的字段 retry（顶层字段集合已冻结，新增字段只能加在 payload 内）
        - /payload/dsh/seq: 小于 minimum 0
        - /type: 应与 verb 一致，期望 command.delete，实际 command.turn
PASS  envelope-valid.json        expected=valid got=valid  issues=0

6/6 样例符合预期
G-4 判据：schema 可校验登记样例（valid / degraded / invalid 各型）—— PASS
```

CI 里由 `ci.yml` 的 `envelope-schema` job 跑同两条命令（v1 步骤保留，v2 步骤追加，互不替换）；结果与期望不符即 job 失败。

## 外层字段（冻结）

必填：`commandId`、`sessionId`、`verb`、`issuedAt`、`producer`、`schemaVersion`。
可选但已登记：`domain`、`type`、`deadlineMs`、`caller{kind,id,scopes[]}`、`traceId`、`payload`。

- 顶层 `additionalProperties: false`：**顶层字段集合即冻结清单**，新增字段只能加在 `payload` 内（立项书 §4.4 冻结规则 2），破坏性变更才升 `schemaVersion`。
- `verb` 闭集＝`turn` / `close` / `resume` / `cancel`；`type` 若出现必须等于 `command.<verb>`（跨字段相等由校验器的语义补校承担，JSON Schema 子集不表达）。
- `producer` 是**字符串**，取值词表与仓内 canonical 事件信封一致（`packages/shared/src/events/types.ts:95`），避免同一个名字出现两种形状。
- `schemaVersion` 首版固定 `1.0`，与 `packages/shared/src/events/factory.ts:53` 的 `CANONICAL_EVENT_SCHEMA_VERSION` 对齐。

## 内层 `payload.dsh`（BD36 新增）

`payload.dsh` 承载 seam 原生 `SessionEvent`：必填 `seq`（整数，从 0 起）、`time`（UTC ISO-8601）、`data`（对象，协议原样透传）；可选 `turn_end`、`turnId`；额外字段允许（只加字段原则，不外扩到外层）。

**无 `payload.dsh` 时如何降级（BD36 定案，读侧口径）**：

1. 判据只做二分——看 `payload.dsh` 是否存在，**不猜测、不补造**（不从外层域信封反推 `seq`/`time`/`data`）。
2. 缺失即「非 seam 可回放事件」：读侧返回**可观测的降级结果**（空/降级标记），**不抛未捕获错误**，也不把降级伪装成空会话。
3. 不迁移历史数据：老事件不重写、不回填，新老共存；写侧只对新产生的 canonical 事件补 `payload.dsh`。
4. 外层域信封的字段集合、语义与写入路径对现有订阅方（portal / 审计 / 消费方）零改动——本 schema 不改任何已有消息。

写侧落点在 engine-bridge（`packages/engine-bridge`），**必须重建镜像才生效**；按设计 v2.6 §三与 v2.7 的口径，该代码改动单列独立 issue（与 I08b-4 同批），本轮只交付设计与 schema。
