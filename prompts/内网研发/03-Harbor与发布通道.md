# 03 · Harbor 与发布通道打通

> 目标：把自研镜像从"本机 tar"变成"集群能拉到的 tag"，并证明发布链路能跑到节点上。这是后面每一次真机验证的运输线。

## 输入

- 镜像：platform-core、scheduler、engine-bridge、engine 基线、门户（LibreChat 二开，约 2.36 GB 完整 api+client）
- 生产 Harbor `192.168.11.50:30090`，命名空间 `weknora`，push 免登录
- 发布机 `192.168.11.47`，发布文件目录 `/root/Documents/[项目名称]/`
- 访问节点 `192.168.11.37:XXXXX`

## 步骤

1. **本地/构建机出 arm64 镜像**：`--platform linux/arm64`；出完立刻取 manifest 证明 `architecture=arm64`，并存证。
2. **打包传输**：`docker save` 成 tar → scp 到 `192.168.11.50:/tmp/`。
3. **在 50 上导入并推送**：`docker load` → `docker tag <本地tag> 192.168.11.50:30090/weknora/<名字>:<tag>` → `docker push`。tag 禁止 `latest`，用语义版本 + 日期（例 `p3-20261124`）。
4. **发布**：把 Deployment/Service/ConfigMap/Secret 模板放 `192.168.11.47:/root/Documents/[项目名称]/`，`kubectl apply` 或 `helm upgrade --install`；发布前先 `kubectl diff` 看变更面。
5. **拉取验证**：节点上确认 `ImagePullBackOff` 不出现；`kubectl describe pod` 里镜像 ID 与推送的一致。
6. **入口验证**：从 `192.168.11.37:XXXXX` 打开页面拿到 200；记录 NodePort/Ingress 实际端口。

## 导入后强制对齐（两条，漏一条就会卡）

离线包里的镜像 tag 与部署清单**不完全一致**，导入后必须手工对齐，否则不是"镜像不存在"就是"整组起不来"。

### 对齐 1：minio（影响存档能力，必做）

- 离线包内 tag：`minio/minio:RELEASE.2025-09-07T16-13-09Z`
- 部署引用：`dsh/minio:local`

不对齐的后果：`ctr images import` 会成功，但集群里没有 `dsh/minio:local` 这个名字 → ImagePullBackOff → **工作区存档 / 恢复 / `out/` 产物回传整条链路不可用**（只能回落本地磁盘，Pod 一重建工作区就丢）。

两种改法，二选一：

```
# A. 打 tag（推荐，不动部署清单）
ctr -n k8s.io images tag minio/minio:RELEASE.2025-09-07T16-13-09Z \
  192.168.11.50:30090/weknora/minio:local
ctr -n k8s.io images ls | grep minio        # 确认两个 tag 都存在

# B. 改部署清单的 image 引用为 minio/minio:RELEASE.2025-09-07T16-13-09Z
```

**还要核一件事**：包内镜像是 alpine arm64 基座 + 官方 arm64 二进制，与原 `dsh/minio:local`（alpine + GitHub 二进制）构造方式等价，但**启动参数必须一致**。用 `docker run --rm -p 9000:9000 -p 9001:9001 <tag> server /data --console-address :9001` 起一次，确认 9000 端口通、`/minio/health/live` 200。参数对不上会出现"容器 Running 但端口不通"。

### 对齐 2：rag-api（取决于是否启用 RAG）

- 离线包内 tag 保留 `registry.librechat.ai/librechat-ai/librechat-rag-api-dev-lite:latest` 前缀。
- 内网物理隔离，该域名解析不到 → 拉取必失败。
- 麻烦点：`packages/portal/librechat/deploy-compose.yml` 里 **librechat 把 `rag_api` 写进了 `depends_on`**，直接 `up` 可能整组起不来，不是只挂一个附属服务。

按是否要 RAG 二选一：

```
# A. 要 RAG：推到内网 Harbor 并 retag
ctr -n k8s.io images tag registry.librechat.ai/librechat-ai/librechat-rag-api-dev-lite:latest \
  192.168.11.50:30090/weknora/librechat-rag-api:latest
# 并改 compose 的 image 引用

# B. 不要 RAG（推荐，省 1.6GB 与一串依赖）：
#   1) 从 deploy-compose.yml 的 depends_on 里删掉 rag_api
#   2) RAG_API_URL 留空
#   3) librechat.yaml 关闭 RAG
```

只删 `depends_on` 不改配置会在运行时连不上；只关配置不删 `depends_on` 仍会尝试起容器。**两处一起改。**

## 验收判据

- minio：`ctr images ls` 里 `dsh/minio:local`（或改后的引用）存在；容器起得来、9000 探针 200；打一次存档+恢复验证不报 S3 连接错。
- rag-api：按选定方案，`kubectl get pods` / `docker compose ps` 里不出现 ImagePullBackOff；若选 B，确认门户起得来且 RAG 入口已隐藏。
- 每个镜像 `architecture=arm64` 有 manifest 证据。
- 集群内 `kubectl get pods` 全 Running，无 ImagePullBackOff。
- 页面 200，端口可写成一条可直接访问的 URL。
- 发布 yaml 里**没有** harbor secret、没有明文凭据。

## 回执要点

镜像清单（名字/tag/架构/大小）、push 输出、`kubectl get pods`、入口 URL、`kubectl diff` 摘要。

## 禁止

- 不在生产节点上直接 `docker build`（除明确授权，且必须留构建日志）。
- 不用 `latest`；不把 Secret 明文写进 yaml；不假设某个 registry 在监听（本地踩过 30002 的坑）。
- 不在未 `kubectl diff` 的情况下直接 apply 覆盖既有 Deployment。
