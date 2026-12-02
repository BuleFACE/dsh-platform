# 内网插件市场索引生成器

把内网 Verdaccio 里的插件包，生成 DSH 可直接消费的**格式 1** `index.json`。
规格依据：`@deepseek-ai/dsh-plugin-market-index` 的 `types.d.ts`（见 `研究记录-20261126/dsh-native-market-facts.md` 第三节）。

## 用法

```bash
# 方式一：从离线包目录（推荐，打包机/内网都能跑）
node gen-index.mjs --dir <放 .tgz 的目录> --out index.json \
  --icon-base http://192.168.66.10:30080/icons

# 方式二：直接问 Verdaccio
node gen-index.mjs --registry http://192.168.66.10:4873 \
  --packages @scope/a,@scope/b --out index.json

# 可选
--title "内网插件市场"      # index 顶层标题
--icon-base <url>          # 不传则不输出 icon 字段
```

本地无 Node 时用便携版：`D:\DoubaoRepo\tools\node-v24.11.0-win-x64\node.exe`。

## 收什么、不收什么

| 包特征 | 处理 | 依据 |
|---|---|---|
| `package.json` 有 `dsh.bundle.patch` | **收**，作为市场商品 | 只有 bundle 才能被选进 `dsh.profile.bundles` |
| 没有 `dsh.bundle.patch` | **跳过** | 官方内部工具包（如 `dsh-tool-todo`）没有 `dsh` 字段，靠 bundles 直接引用，不是商品 |
| `dsh.client.platform === "web"` | 进界面型，标 `native` | 在 Portal 里无界面效果（见方案 C 第九节） |
| 有 Portal manifest | 进界面型，标 `portal` | 按我们规范改造过，可用 |
| keywords 含 `preset` 或包名含 preset | 进预设，`category=预设` | 预设是 bundle 补丁插入 `@deepseek-ai/dsh-agent-preset` 行 |

## 分类映射

`keywords` → `category`：`mcp`→MCP、`skill`→技能、`ui/front`→界面、`skin/theme`→皮肤、`tui/terminal/shell`→终端、`session/chat`→会话、`preset/agent`→预设，其余 → 工具。

`channel`：`channel:functional` / `channel:ui` / `channel:preset`，界面型再叠 `native` 或 `portal`。
前端三个 tab 就是按这三个 label 过滤（`search` 的 `labels` 是"全部具备"语义）。

## 输出示例

```json
{
  "format": 1,
  "title": "内网插件市场",
  "metadata": {
    "categories": { "工具": { "title": { "zh": "工具", "en": "Tools" } } },
    "labels": { "channel:functional": { "title": { "zh": "功能插件", "en": "Functional" } } },
    "sortKeys": {}
  },
  "plugins": [{
    "name": "@scope/pkg",
    "title": "…", "description": "…",
    "icon": "http://…/icons/<unscoped>/icon.svg",
    "metadata": { "category": "工具", "keywords": [], "labels": ["channel:functional"], "sortKeys": {} },
    "versions": [{ "version": "0.2.1", "publishTimestamp": 1764000000,
                   "source": { "type": "npm", "registry": "http://192.168.66.10:4873" },
                   "engines": { "dsh": ">=0.2.0-rc.2" } }]
  }]
}
```

## 内置校验（照搬格式 1 规则）

- `format` 必须为 `1`
- `versions` 非空且**按 SemVer 降序**
- `category` / `labels` / `sortKeys` 里出现的 id 必须在顶层 `metadata` 声明过
- `source.type` 只能是 `npm`（可带 `registry`）或 `git`（`https` url + 40 位小写 commit）
- `publishTimestamp` 必须是正整数
- 包名在索引内唯一

校验不过直接非零退出，不写文件——防止一份坏索引被市场读走。

## 内网落地

1. 打包机产出 `.tgz` 后跑一次：`--dir packed --out index.json`。
2. `index.json` 和 `icons/` 一起放进市场服务的静态目录（nginx 或现有 `dsh-plugin-market` 服务）。
3. profile patch 里把索引源指过去（`!!js` 读环境变量）：
   ```yaml
   - id: plugin-market
     config:
       indexes: !!js [process.env.DSH_MARKET_INDEX]
   ```
4. 发版后索引有变，DSH 侧靠 `cacheTtlMs`（默认 10 分钟）或显式 `refresh` 生效。

## 已知限制

- `title` 取 `displayName`，没有则退化为包名。建议插件包在 `package.json` 加 `displayName`，否则市场列表里全是包名。
- 本地 `--dir` 模式没有 registry 的发布时间，用 tgz 文件 mtime 顶替；要精确时间用 `--registry` 模式。
- 不生成 `sortKeys`（缺下载量数据源），排序用 `index` / `relevance` / `published`。
