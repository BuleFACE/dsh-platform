# Python 客户端线（B29 · I51 起）

内网演示期的 Python 侧交付物：**`dsh_sdk`（SDK）+ `dsh_cli`（命令行）**。
两条线共用同一个构建入口（本目录的 `pyproject.toml`），**不各自再建一套**——后面 I55–I59 都长在这棵树上。

## 目录

```
clients/python/
├── pyproject.toml          # 唯一构建/测试入口（setuptools + pytest 配置）
├── README.md               # 本文件
├── dsh-sdk/
│   ├── dsh_sdk/            # 包本体
│   └── tests/              # pytest 用例
└── dsh-cli/
    ├── dsh_cli/            # 包本体（入口 dsh_cli.__main__:main）
    └── tests/
```

## 怎么跑

只依赖标准库 + `pytest`（不引 `requests`/`httpx`，内网离线环境好装）。

```bash
# 1) 只跑测试（不用安装，pyproject 里已配好 pythonpath）
cd clients/python
python -m pytest -q

# 2) 装成可执行（可选，装了才有 `dsh` 命令）
cd clients/python
python -m pip install -e .
dsh --help
```

Python 3.10+（本机验证用 3.13）。Windows / Linux 同一套代码。

## 命令怎么用

```bash
# 登录：门户 accessToken 换平台令牌，落盘到 ~/.dsh/credentials.json
dsh login --base-url http://192.168.66.10:30180/api/dsh --portal-token <门户 accessToken>
dsh whoami                 # 组织 / 角色 / 权限 / 令牌过期时间（读本地）
dsh whoami --refresh       # 顺手续一次（= 再换一次，契约没有 refresh token）
dsh logout                 # 清凭据 + cookie

# 对话（facade SSE；思考进 stderr、正文进 stdout）
dsh chat --agent butler --api-key <facade apiKey> "今天有什么要我处理的？"
dsh chat --agent butler --no-think "同上，不要思考过程"

# 会话（C1/C2 只认 X-Internal-Token，所以这几个命令要 --internal-token）
dsh session ls                          # 列本地记过的会话；`*` 是当前
dsh session ls --online                 # 顺带 GET bind 探远端还在不在
dsh session resume s-01J...             # 确认远端存在并设为当前
dsh session close s-01J... --reason demo
dsh session close --all
```

全局选项（可写在子命令前后）：`--base-url`（或 `$DSH_BASE_URL`）、`--ca-bundle`（或 `$DSH_CA_BUNDLE`）、
`--insecure`（关 TLS 校验，每次都打告警）、`--timeout`（秒）。`--internal-token` / `$DSH_INTERNAL_TOKEN`
只用于会话面（C1/C2），`--api-key` / `$DSH_API_KEY` 只用于 facade（shadow 档必过）。

新增命令**不需要改 `__main__.py`**：同包模块只要声明 `COMMANDS = {命令: (入口函数名, 帮助)}` 就会被自动收进命令表，
参数由 `add_arguments(parser, command)` 钩子注册。

## 退出码

| 码 | 含义 | 典型场景 |
|---|---|---|
| 0 | 成功 | 正常收完 |
| 2 | 参数或配置不对 | 缺 `--agent`、缺地址、缺令牌、未知动作 |
| 3 | 命令尚未落地 | 骨架期命令对应模块还没写 |
| 4 | 认证失败 | 门户令牌失效、不在任何组织、内部令牌不对 |
| 5 | 流中断且不可续 | facade 无续传，已输出内容后断流 |
| 6 | 远端没有这个对象 | 会话已不存在（`404 SESSION_NOT_FOUND`） |
| 7 | 版本/状态冲突 | 409 `CONFLICT`（`org config set` 的 `If-Match` 过期；`details.current` 是最新版本）、409 `PRESET_STATE_CONFLICT`（重复 publish）、428（漏 `If-Match`） |

脚本判定：`2` 改参数、`4` 重新登录、`5` 重跑命令、`6` 换对象、`7` 读到当前版本后带 `--if-match <updatedAt>` 重发（`--if-match '*'` 是"我确实要覆盖、且可能在新建"的显式表态，用于该组织还没有配置行时）。

## 口径（写死，不各写一套）

| 主题 | 口径 |
|---|---|
| 认证 | 门户 accessToken → `POST /v1/auth/exchange` 换平台令牌；**没有 refresh token**（契约 §2.2），过期就重新 exchange |
| 令牌续期 | `exp - 60s` 前主动换；服务端回 401 时**再换一次并重放原请求一次**，不无限重试 |
| 凭据落盘 | `~/.dsh/credentials.json`，权限 600；Windows 无 DPAPI 时**明文 + 明示风险**（CLI 启动打印一行告警） |
| CA | `--ca-bundle` / `DSH_CA_BUNDLE` 覆盖系统信任；`--insecure` 才关校验（默认开） |
| SSE | facade 的 `chat/completions` 是 OpenAI chunk（`data: [DONE]` 结束），**不是** AG-UI；两套流不许混（契约 §4.1） |
| 错误 | 统一解析 `{"error":{"code","message"}}` 信封（契约 §1.3），抛 `DshHttpError(status, code, message)` |

## 测试怎么造环境

用例自带一个 `http.server`（线程内起、随机端口），真实走 HTTP/cookie/SSE，不打桩函数。
TLS 相关只测 `ssl.SSLContext` 的构造（自签 CA 能配、缺文件报错），**不自签证书**——
真证书联调放在内网验收，不把私钥塞进仓库。
