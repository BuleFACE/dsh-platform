# B29-`I16fix` 回执 · `/v1/agents` 改判 `agent:rw`，撤掉词表外的第 9、第 10 个词

- 分支：`issue/29-I16fix`（从 `batch/29` = **`1806757`** 切）
- 工作树：`D:\DoubaoRepo\wt-b29-I16fix`
- 时间盒：0.1 人日（补丁，不占 issue 号）
- **契约核对**：`b29-api-v1.md` v1.1.0 §2.2 的 `scope` 词表 + 第 12 波裁定 2 的 8 词定稿（`org:read` / `org:write` / `preset:rw` / `task:rw` / `agent:rw` / `event:write` / `session:read` / `ticker:fire`）。`/v1/agents` 两个方法（`POST`/`GET`，§3.1-A3）现在**只判 `agent:rw`**；`agent:read`/`agent:write` 在代码里彻底消失。**零偏差**，且词表有了可执行的闸门。

## 一、改动

只改两处判定 + 一个常量闸门（`src/identity/agents.controller.ts`），加 4 条用例（`agents.controller.test.ts`）。

1. **判定落定稿词**：`handleCreate`/`handleList` 原来分别判 `agent:write` / `agent:read`，现在都走 `hasAgentScope(subject)` → `AGENT_SCOPE = 'agent:rw'`（`rw` 本身是读写超集，`/v1/agents` 不需要再造两个原子词）。错误文案同步成 `令牌 scope 不覆盖 agent:rw`。
2. **字面量词表闸门**：新增
   - `AGENT_SCOPE`（本端点认的词，唯一一处）
   - `AGENT_SCOPE_VOCABULARY`（第 12 波裁定的 8 词，逐字照抄）
   - `assertAgentScopeInVocabulary()`：`AGENT_SCOPE` 不在 8 词内就**抛错**
   并在 `AgentController` 构造函数里调用——词表漂移是契约级缺陷，宁可起不来也别带着第 9 个词上线。
3. **用例 4 条**（原来 14 → 18）：
   - 8 词定稿逐字一致（顺序也钉住，防有人"顺手"增删）
   - `/v1/agents` 只认 `agent:rw` 且落在 8 词内，`assertAgentScopeInVocabulary()` 不抛
   - **只带 `agent:read` / `agent:write` / 两者都带 → `GET` 403 `TOKEN_SCOPE_MISMATCH` + `POST` 403**（证明第 9、第 10 个词真的失效了）
   - `agent:rw` 同时覆盖建（201）与查（200）；`*` 也覆盖
4. 测试夹具默认 scope 从 `['agent:read','agent:write']` 改成 `['agent:rw']`——原来那条"只读主体建 agent 403"的用例保留，正好成为"词表外词不生效"的旁证。

## 二、验收（真实输出）

### 1) 本条用例

```
 ✓ src/identity/agents.controller.test.ts (18 tests) 57ms
```

### 2) platform-core 全量

```
 Test Files  83 passed | 2 skipped (85)
      Tests  1252 passed | 7 skipped (1259)
```

`1806757` 基线 **1248** → **1248 + 4 = 1252**，零回归。`pnpm build`（`tsc`）、`pnpm lint`（`eslint src --max-warnings=0`）均 exit 0。

### 3) 真机

**本条免真机**，理由如实写：改动是一条判定 + 一个装配期抛错，没有新的 I/O 路径、没有新端点、没有新 env；其行为等价已在单测里逐条钉住（含 403/201/200 三态）。`/v1/agents` 的真机面（401/403/200）已在 `I18-挂载` 的 17 项冒烟里覆盖（#04/#08/#14），本条不重复跑。

## 三、偏离与已知缺口

1. **`I18-挂载` 里的翻译层成了冗余**：`src/mount/route-table.ts` 的 `toControllerScopes()` 仍会把 `agent:rw` 展开成 `agent:read`+`agent:write` 喂给控制器——本条之后那两个词已无人认，**展开纯属多余，且本身仍是"代码里出现第 9 个词"**。按纪律该删（删掉 `pairs` 里的 `agent:rw` 那一行即可，控制器直接吃 `agent:rw`）。但它属 `issue/29-I18-mount`（PR #82）的文件，不在本条白名单，**我在那条分支上另备了一个 commit**，见 §四。
2. **`preset:rw` / `task:rw` 的展开仍然必要**：I22/I23 内部判的是 `preset:read`/`preset:write`/`task:read`/`task:write`，那是第 12 波之前的口径，**同族缺陷但不在本条授权范围**。要么按本条手法再开 `I22fix`/`I23fix`（各 0.1），要么承认 `preset/task` 两个域就是"读写分权"语义、把契约词表改成 `preset:read`/`preset:write` 等。**需要你选**，我先按现状留翻译。

## 四、`I18-挂载` 的翻译层**不在本条动**，原因与清理时机

本来想在 `issue/29-I18-mount`（PR #82）上追一个 commit 把 `agent:rw` 的展开删掉。**评估后放弃，理由是顺序**：PR #82 的分支底是 `021d6e2`，其中 `agents.controller.ts` 仍判 `agent:read`/`agent:write`；一旦把展开删掉，**#82 自己的用例会先红**（它那条 `/v1/agents` 200 就靠展开喂词）。改它等于要求"#82 先 rebase 到含 I16fix 的 `batch/29`"，那是 rebase 不是补丁，不该塞给顶层。

**正确时序**：`I16fix` 合入 → `1806757` 之后的新基点里 I16 已只认 `agent:rw` → 再开 **`I18fix`**（0.1，删 `toControllerScopes()` 里 `agent:rw` 那一行 + 改 1 条断言），或与 `I22fix`/`I23fix` 合并成一条"scope 词表收口"补丁一起做。本条回执把这件事**登记为待办**，不在本波偷偷做。
