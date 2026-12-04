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
