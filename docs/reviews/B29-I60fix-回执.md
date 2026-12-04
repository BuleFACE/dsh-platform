# B29-I60fix 回执 · 04 补 9 条 secretKeyRef + README 退出码 7 + `--agent` 走 `metadata.agentPreset`

- 分支：`issue/29-I60fix`（自 **`7724696`**＝`batch/29` 当前头切，派单指定）
- 工作树：`D:\DoubaoRepo\wt-b29-I60fix`
- 时间盒：0.15 人日（一个 PR，做完即停）
- **契约核对**：**本条不改契约**（`docs/contracts/b29-api-v1.md` 一字未动）。三处改动都只是把已定契约落实到"能被装配起来"的层面：① `04-platform-core.yaml` 的 9 条 `secretKeyRef` 键名与 `02-secret.yaml`、`config.loader.ts` 的 `IDENTITY/ORG/BUTLER/EVENTS_ENV_KEYS` **逐字对齐**（这套键名是 I46/I53 的部署口径，不是新名字）；② README 退出码 `7` 是 I58 已实现、已真机验的 `CONFLICT`/`PRESET_STATE_CONFLICT`/`428` 归并码，此处只是把它写进表；③ `--agent` 改发 `body.metadata.agentPreset`——这是 `engine/dsh-bridge.adapter.ts` 唯一读的那条通道（`request.metadata.agentPreset`，其次回落部署级 `agentPresetDefault`），`body.model` 在 facade 只落审计。零语义偏差。

## 一、改动

| 路径 | 说明 |
|---|---|
| `deploy/platform-core/04-platform-core.yaml` | **+63 行 / 9 条 `secretKeyRef`**（白名单）：identity 3（pg url / ES256 私钥 / 公钥）、`DSH__AUTH__PORTALJWTSECRET`、org 2（pg url / token）、`DSH__EVENTS__TOKEN`、`DSH_TICKER_TOKEN`、`DSH_MCP_SERVICE_TOKEN`，全部 `optional: false` |
| `packages/platform-core/src/config/deploy-keys.test.ts` | **`PENDING_DEPLOYMENT_ENV` 清空成 `{}`**（保留机制，将来再"先补 02 后补 04"要登记）；新增 `REQUIRED_SECRET_ENV`(9) 正向表 + 一条新用例（13 → **14**），同时断言这 9 条必须是 `optional: false` |
| `clients/python/README.md` | 退出码表补 **7**（含义写"版本/状态冲突"，列 `CONFLICT` / `PRESET_STATE_CONFLICT` / `428`），判定句补 `7` 的处置 |
| `clients/python/dsh-cli/dsh_cli/chat.py` | **`--agent` 改发 `body.metadata.agentPreset`**；`body.model` 保留并注释"仅审计"；模块 docstring 与 `--agent` 的 help 同步 |
| `clients/python/dsh-cli/tests/test_chat.py` | 新增 `test_chat_agent_goes_through_metadata_agent_preset`（钉住 `metadata` 内容 + `set(body)` 恰好四个键）；`test_chat_request_shape` 的 `model` 断言改成"仅审计"口径；抬头 docstring 同步 |
| `docs/reviews/B29-I60fix-回执.md` | 本文件 |

**没动的**：`app.module.ts`、`config.loader.ts`、`01-config.yaml`、`02-secret.yaml`（I60 已落库，按你的裁定不改已合 commit）、`dsh_cli/agents.py`（见 §三.1）、`b29-api-v1.md`。

## 二、验收（真实输出）

### 1) platform-core

```
$ pnpm --filter @dsh/shared build          → tsc 无输出（exit 0）
$ cd packages/platform-core
$ pnpm exec vitest run src/config/deploy-keys.test.ts
 ✓ src/config/deploy-keys.test.ts (14 tests) 81ms      ← I60 是 13 条，本条 +1
 Test Files  1 passed (1)
      Tests  14 passed (14)

$ pnpm exec vitest run
 Test Files  92 passed | 2 skipped (94)
      Tests  1415 passed | 7 skipped (1422)           ← I60 基线 1414，+1 即本条新用例
 Duration  116.53s

$ pnpm exec tsc -p tsconfig.build.json --noEmit        → exit 0
```

### 2) 负向验证（这道闸真的会红）

把 `04` 里 `DSH__ORG__TOKEN` 的 `key:` 故意改成 `events-token`，用例立刻红：

```
× B29-I60 · 配置面键名 ↔ 部署 yaml 对账 > I60fix：九把敏感 env 都进了 04，且逐把指到确定的 02 键
  → 04-platform-core.yaml 缺挂或挂错键：DSH__ORG__TOKEN→ 期望 org-token，实际 events-token
```

复原后重跑 14/14 绿（复原是手工重写那一段，`git checkout` 会把未提交的 9 条一起抹掉——踩过一次，已重做）。

### 3) Python 线

```
$ cd clients/python && python -m pytest
154 passed, 1 skipped in 61.02s        ← 基线 153，+1 即本条新用例
```

新用例断言：`body["metadata"] == {"agentPreset": "preset-chenhui"}`、`body["model"] == "preset-chenhui"`、`set(body) == {"model","metadata","messages","stream"}`（多发字段会被 facade 静默丢弃，钉住防人乱加）。

### 4) 装配核对（人工）

`04` 里 25 条 `env`（`envFrom` 之外），其中 `secretKeyRef` 19 条：10 条原有 + **9 条新增**；`DSH__SESSION__PG__POOLMAX` 仍是明文 `"5"`。9 条新键全部在 `02-secret.yaml` 里有对应（`deploy-keys.test.ts` 的"04 引用的键必须都在 02"那条也一起过）。

## 三、偏离与已知缺口

1. **白名单里的 `dsh_cli/agents.py` 是笔误：`--agent` 在 `chat.py`（I54 写的）**。`agents.py` 只有 `register/trace/log` 三条，全文没有 `--agent`；`chat.py` 才是 `--agent` → `body` 的装配点。所以我改的是 **`chat.py` + `tests/test_chat.py`**，`agents.py` 一行未动。若坚持只动 `agents.py`，这条改动无处落地。**请追认这处文件替换。**
2. **`metadata.agentPreset` 现在仍然到不了引擎——差的正是你排给 B30 的那 0.1**。链路：`facade.controller.ts` 造 `SessionOpenRequest` 时只塞 `metadata: { requestId }`（`chatCompletions`，224–229 行），`body.metadata` **没有透传**；`pipeChatCompletion` 造 turn 时只取 `messages/max_tokens/temperature`（`packages/shared/src/facade/openai.ts` 190–194 行）。所以本条之后 `dsh chat --agent X` 的 body 是"最终口径"，但**引擎仍按部署级 `agentPresetDefault` 选**，直到 facade 加一行透传。我把这个事实写进了 `chat.py` 的注释和用例断言旁边，不让后来人误以为 I60fix 之后 `--agent` 就灵了。**没有偷偷改 facade**（不在白名单）。
3. **9 条全写 `optional: false`**：因为 `01-config.yaml` 里这四面已 `enabled=true`，缺料就该 `CreateContainerConfigError` 当场炸，而不是带空串跑成"起来了但不干活"。新用例额外断言这 9 条必须是 `optional:false`——将来谁要把某面默认关掉，得连这条一起改，会被提醒。
4. **`DSH__IDENTITY__PG__URL` 与 `DSH__ORG__PG__URL` 都指 `session-pg-url`**：与 `02` 现有键一致，没新造 `identity-pg-url`/`org-pg-url`（三面共库是 dsh23 的现状；要分库再加键）。
5. **`02` 里的 `CHANGE_ME_*` 仍是占位**：`optional:false` + 占位值 = Pod 能起、令牌无效（调用方 401）。填真值是部署动作，不属本条；本条只保证"键不再缺"。
6. **`PENDING_DEPLOYMENT_ENV` 保留为 `{}` 而不是删掉**：机制本身有用（下次"先补 02、后补 04"必须显式登记一笔，用例红着提醒删项）。注释已写清"B29-I60fix 之后为空"。
7. **README 只补了 `7` 这一行**：`3`（命令未落地）现在实际上已经没有触发路径（骨架期早已过去），但删它会动 I52 的语义，不在本条范围。

## 四、待批

1. **追认白名单文件替换**（§三.1：`chat.py` 代替 `agents.py`）。
2. **facade 透传 `body.metadata` 的那一行**：按计划进 B30（0.1）我没碰。如果你希望"演示当天 `--agent` 就真的生效"，那就得在 B29 尾巴上加一个 3 行改动（`facade.controller.ts` 把 `body.metadata` 合进 `sessions.open` 的 `metadata`，`requestId` 优先），**超出本条白名单，等你一句话**。
3. `3`（命令未落地）这一行要不要从 README 退出码表删掉——留着不算错，但已经没人会返回它。
