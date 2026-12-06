# B31-I10 真机验证原始记录归档

2026-12-07 在测试 VM `192.168.66.10` 上取得，对应回执 `../../B31-I10-回执.md` §八。

## 文件

| 文件 | 说明 |
|---|---|
| `seg1.out` | ① 写之前：临时 home 无 `.credentials.yaml`，启动 sdk profile 的探针输出（`MCP_CREDENTIAL_NOT_FOUND`） |
| `seg2.out` | ② 写之后：物化 0600 文件后启动，后台连接 `connected`、模板解析得 Bearer、probe `ok:true` |
| `seg3.out` | ③ 0644 反证：provider 拒读，报 `readable beyond its owner (mode 644)` |
| `seg4.out` | ④ 0600 恢复：错误消失，`connected`，解析值同 ② |
| `seg1-config.txt` | ① 的 `--dump-config` 记录：MCP 传输串 `${credential:ECHO_TOKEN}` 已进 mcp-manager 配置 |
| `requests-2.txt` | ② 假 MCP 端点（容器内 `127.0.0.1:8899`）收到的请求与 `Authorization` 头全量记录 |
| `requests4.txt` | ④ 假端点全量记录 |
| `b31-i10v-seg1-plugin.sh` | ① 临时 home 搭建 + 启动脚本（含探针插件与 profile patch 内联） |
| `b31-i10v-seg2a.sh` | ② 物化落盘 + 权限/字节核验脚本 |
| `b31-i10v-seg2b.sh` | ② 假端点启动 + sdk profile 启动脚本 |
| `b31-i10v-seg3.sh` | ③ 0644 反证脚本 |
| `b31-i10v-seg4.sh` | ④ chmod 600 恢复 + 启动脚本 |

## 口径备注

- 镜像 `engine-bridge-test:b30-fdbd8b0`；闭包只读挂载既有 `dsh-b30_runtime-bundle` 卷（`0.2.3-alpha.3`）。
- 全部试验在 `/tmp/i10v/home1`–`/tmp/i10v/home4` 临时 home 与 `docker run --rm` 一次性容器内；未改在跑 `dsh-b30` 栈。
- 探针插件 `probe-mcp.mjs` 由脚本内联生成在临时 profile `plugins/` 下，仅用于把进程内 `mcpManager` 状态 / 模板解析错误码取到 stderr；不是产品代码，未入仓。
- 测试凭据为固定假值 `s3cr3t-echo-123`；模型层未验证（容器内 `DEEPSEEK_BASE_URL` / `DEEPSEEK_API_KEY` 为空）。
