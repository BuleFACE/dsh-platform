# B31-I09b-1 · engine-bridge 最小 Pod（`dsh-b31`）

本目录是 **B31-I09b 拆出的前段**：只验「引擎侧最小 Pod 的卷生命周期」。
不含 platform-core / portal / scheduler / 端到端 Agent 会话——那部分记台账 **D10**，不在 B31。

## 判据（五步，第五条唯一有意义）

1. 起 Pod → profile 从 Gitea 物化到 `$DSH_HOME/profiles/<name>/`
2. 凭据写入 emptyDir home，`ls -l` 看到 `600`
3. MCP 请求带 Bearer 打通（同 Pod 的 `mcp-fake` sidecar 记到 `Authorization` 头）
4. `kubectl delete pod` → 重建
5. **重建后**：profile 重新物化 + 凭据重放 + MCP 请求再次打通

## 与 `deploy/k8s/24-engine-real.yaml` 的差异（只此三处，不改那份清单）

| 项 | 24-engine-real | 本目录 | 依据 |
|---|---|---|---|
| `dsh-home` | hostPath `/home/raticat/dsh23-runtime/dsh-home-24` | **`emptyDir` + `sizeLimit: 1Gi`** | BL-D01/D05；hostPath home 把凭据留在持久卷上，违反 C5 |
| `dsh-runtime` | hostPath `dsh23-runtime`（0.2.1-rc.3） | hostPath `/home/raticat/b31-runtime/runtime/dsh`（0.2.3-alpha.3） | 版本不匹配会在第一步给假失败 |
| 事件存储 | `nats` | `memory` | 本条判据里没有 history；nats 会把「卷没起来」和「nats 没通」混成同一个失败 |
| `workspace` | `emptyDir: 2Gi`（B31-I09a） | 同左 | BL-C18 |
| `shim-script` / `plugins-src` | 只读 hostPath | 同左 | BL-D07：只读代码/插件层允许走节点 hostPath |

`sizeLimit` 取值依据见 `20-engine-b31.yaml` 内注释（home 只装 profile 三文件、sessions 元数据、
`.credentials.yaml`、`scratch/_inbox/<sid>/`；产物在 `/workspace` 另一卷）。

## 部署（测试机 `192.168.66.10`）

```bash
# 1) 命名空间
kubectl apply -f 00-namespace.yaml

# 2) 仓库拉取凭据（dsh23 那套是历史 import 进 containerd，新 ns 必须自带）
set -a; . ~/.dsh-secrets/acr.env; set +a
kubectl -n dsh-b31 create secret docker-registry acr-pull \
  --docker-server=crpi-93ikroyfx4jxaoyi.cn-beijing.personal.cr.aliyuncs.com \
  --docker-username="$ACR_USERNAME" --docker-password="$ACR_PASSWORD"

# 3) 业务 Secret（占位文件不 apply；一律命令注入，值只从仓外 env 取）
set -a; . ~/.dsh-secrets/gitea.env; set +a
kubectl -n dsh-b31 create secret generic dsh-b31-tokens \
  --from-literal=INTERNAL_TOKEN="$(openssl rand -hex 24)"
kubectl -n dsh-b31 create secret generic dsh-echo \
  --from-literal=DSH_ECHO_CREDENTIAL="s3cr3t-echo-123"        # 假值，与 B31-I10 证据同口径
kubectl -n dsh-b31 create secret generic ark-creds \
  --from-literal=ARK_KEY=unused --from-literal=ARK_UPSTREAM=unused
# DSH_GITEA_TOKEN 必须是 dsh-user-1 的 access token（read:repository），不是账号口令：
#   实测 http://oauth2:<token>@…/dsh-user-1/dsh-config.git → clone 成功
#        http://oauth2:<口令>@…                              → remote: Failed to authenticate user
kubectl -n dsh-b31 create secret generic gitea-config \
  --from-literal=DSH_GITEA_TOKEN="<dsh-user-1 access token>"

# 4) 清单
kubectl apply -f 20-engine-b31.yaml

# 5) 服务端语义校验（不想真起时）
kubectl apply -f 20-engine-b31.yaml --dry-run=server
```

## 跑一轮（判据 1–5）

```bash
NS=dsh-b31
POD=$(kubectl -n $NS get pod -l app=engine-b31 -o jsonpath='{.items[0].metadata.name}')
TOK=$(kubectl -n $NS get secret dsh-b31-tokens -o jsonpath='{.data.INTERNAL_TOKEN}' | base64 -d)

# 1) 起会话 + 一发 turn：profile 物化发生在 SDK 宿主 spawn 之前（I06）
kubectl -n $NS exec $POD -c engine-bridge -- node -e '
  const t=process.env.TOK, b="http://127.0.0.1:8100";
  (async()=>{
    const r1=await fetch(b+"/v1/sessions",{method:"POST",headers:{"content-type":"application/json","x-internal-token":t},body:JSON.stringify({sessionId:"i09b-1"})});
    console.log("sessions",r1.status,await r1.text());
    const r2=await fetch(b+"/v1/sessions/i09b-1/turns",{method:"POST",headers:{"content-type":"application/json","x-internal-token":t},body:JSON.stringify({input:"hi"})});
    console.log("turns",r2.status,(await r2.text()).slice(0,400));
  })();' # 需把 TOK 传进去：kubectl exec -c engine-bridge -- env TOK=$TOK node -e '...'

# 2) profile 物化 + 凭据 600
kubectl -n $NS exec $POD -c engine-bridge -- sh -c \
  'ls -la /app-dsh-home; ls -la /app-dsh-home/profiles/sdk; ls -l /app-dsh-home/.credentials.yaml'

# 3) MCP 带 Bearer
kubectl -n $NS logs $POD -c mcp-fake | grep Authorization

# 4) 删 Pod 重建
kubectl -n $NS delete pod $POD --wait=false

# 5) 重建后再跑 1)–3)，对比：profile 重新物化、凭据重新 600、mcp-fake 再次记到 Bearer
```

## 未测项（不许写成已验证）

- `sizeLimit` 压满行为（基线 §8.5.5 `:1097`）——本条只证清单语义与重建语义。
- 模型层真实回合：Pod 内不注入 `DEEPSEEK_*`，模型链路不在本判据内。
- 真实上游 MCP 的协议兼容性：`mcp-fake` 只证「请求发出 + Authorization 头透传」。
- platform-core 全栈进 k3s + 端到端会话：台账 **D10**。

## 清理

```bash
kubectl delete namespace dsh-b31     # 只删本命名空间；不碰 dsh23 / dsh-b30 / matrix-* / mm-*
```
