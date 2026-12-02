# 会话存储与事件总线设计：NATS JetStream

日期：2026-11-28
状态：选型已定，待实施
关联：D12（L2 主体无状态，事件总线单独一层）

---

## 一、结论

**会话事件的持久化与恢复，统一由 NATS JetStream 承担。DSH 引擎不再把会话写到本地盘，Pod 完全无状态。**

选型：`nats-server 2.11`，**单节点 + file storage + PVC**，ARM64 官方镜像。

**同时作废 PVC 方案。** 之前在生产部署包里给的 `dsh-home-<user>` local-path PVC 全部取消：
- local-path 的 PV 绑节点，三节点集群里节点故障会导致该用户会话不可用
- PVC 只是我在真机上验证"会话能否跨 Pod 存活"的手段，不是架构选型
- L2 无状态的正确落地是会话外置到 L3，而不是给 L2 挂一个本地卷

生产部署里 DSH_HOME 改挂 `emptyDir`，会话数据全部走 JetStream。

这条决策同时解决两件事：

1. **L2 无状态**——Pod 可以随便重建、随便调度，用户会话不丢
2. **D12 的事件总线**——平台事件（登录、任务状态、Pod 生命周期）也走同一条 stream，不另建系统

---

## 二、为什么不选其他方案

| 方案 | 否决理由 |
|---|---|
| Kafka | 数据量太小（4.4 GB/年），Kafka 的优势是吞吐不是归档；按 session 重放要扫分区，语义不匹配；运维成本对单人团队过重 |
| Redis Stream | 语义最接近，但所有会话常驻内存，4.4 GB/年 的内存成本不可接受；AOF/RDB 持久化是"尽力而为"，掉电可能丢尾部 |
| RabbitMQ | 消费即删，没有 replay 语义，恢复会话做不到 |
| MinIO/S3 + 索引 | 对象存储不支持追加写，必须分片，写入有攒批延迟；多一套索引库要维护 |
| PostgreSQL 单表 | 最简单、量级也扛得住，但不具备"总线"属性——多订阅者、广播、consumer group 都要自己实现 |

**JetStream 是唯一同时满足"append-only 日志语义 + 持久化 + 多订阅者 + 轻量"的选项。** 它的 Stream 本质就是带序号的持久化日志，和 DSH 的 `session.v4.jsonl.zstd` 是同一种数据结构。

---

## 三、架构分层

```
┌─────────────────────────────────────────┐
│ L1  接入层                                │
│   LibreChat（仅认证 + 壳）、Web/桌面客户端   │
└──────────────────┬──────────────────────┘
                   │ 会话路由
┌──────────────────▼──────────────────────┐
│ L2  引擎执行层（无状态）                    │
│   每用户一个 Pod，DSH 引擎                  │
│   DSH_HOME 挂 emptyDir，重启即弃           │
└──────────────────┬──────────────────────┘
                   │ publish / subscribe
┌──────────────────▼──────────────────────┐
│ L3  事件总线 + 存储层                       │
│   NATS JetStream（单节点 + PVC）           │
│   Stream: DSH_SESSIONS                    │
└─────────────────────────────────────────┘
```

**关键点：L2 里没有任何持久化状态。** Pod 被删、被调度到别的节点、OOM 重启，都不影响会话——因为会话不在 Pod 里。

---

## 四、NATS 部署

### 4.1 镜像

`nats:2.11-alpine`（官方有 arm64 变体，约 30 MB）。推到 `192.168.11.50:30090/weknora/nats:2.11-alpine`。

### 4.2 配置 `nats.conf`

```
port: 4222
http_port: 8222

jetstream {
  store_dir: "/data/jetstream"
  max_mem_store: 256MB
  max_file_store: 20GB
}

authorization {
  users: [
    { user: "dsh",
      password: "REPLACE_ME",
      permissions: { publish: ">", subscribe: ">" } }
  ]
}
```

`max_mem_store` 只做加速，真正的数据在 `store_dir`。给 256 MB 足够，不要调大——调大只会让内存占用变高，不会让数据更安全。

### 4.3 部署 yaml

```yaml
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: nats-data
  namespace: dsh
spec:
  accessModes: ["ReadWriteOnce"]
  storageClassName: local-path
  resources:
    requests:
      storage: 20Gi
---
apiVersion: v1
kind: ConfigMap
metadata:
  name: nats-conf
  namespace: dsh
data:
  nats.conf: |
    port: 4222
    http_port: 8222
    jetstream {
      store_dir: "/data/jetstream"
      max_mem_store: 256MB
      max_file_store: 20GB
    }
    authorization {
      users: [
        { user: "dsh", password: "REPLACE_ME", permissions: { publish: ">", subscribe: ">" } }
      ]
    }
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: nats
  namespace: dsh
spec:
  replicas: 1
  strategy:
    type: Recreate
  selector:
    matchLabels: { app: nats }
  template:
    metadata:
      labels: { app: nats }
    spec:
      containers:
        - name: nats
          image: 192.168.11.50:30090/weknora/nats:2.11-alpine
          args: ["-c", "/etc/nats/nats.conf"]
          ports:
            - containerPort: 4222
            - containerPort: 8222
          resources:
            requests: { memory: "256Mi", cpu: "200m" }
            limits: { memory: "1Gi" }
          volumeMounts:
            - name: conf
              mountPath: /etc/nats
              readOnly: true
            - name: data
              mountPath: /data
      volumes:
        - name: conf
          configMap: { name: nats-conf }
        - name: data
          persistentVolumeClaim: { claimName: nats-data }
---
apiVersion: v1
kind: Service
metadata:
  name: nats
  namespace: dsh
spec:
  selector: { app: nats }
  ports:
    - port: 4222
      name: client
    - port: 8222
      name: monitor
```

**注意**：NATS 是 Stateful，`replicas: 1` 且 `strategy: Recreate`。PVC 是 local-path（RWO，绑节点），意味着 NATS 固定在某一台机器上——这可以接受，因为它是**唯一**的有状态组件，一台机器承担，故障时手动迁移（数据在 PVC 目录里，tar 走即可）。

---

## 五、Stream 与 Subject 设计

### 5.1 只建一条 stream

```bash
nats stream add DSH_SESSIONS \
  --subjects "dsh.>" \
  --storage file \
  --retention limits \
  --max-bytes 20GB \
  --max-age 365d \
  --discard old \
  --replicas 1
```

不要按用户分 stream。NATS 的 subject 本身就是层级命名，单 stream 里用 subject 天然隔离，管理成本最低。

### 5.2 Subject 命名规范

| 用途 | Subject | 说明 |
|---|---|---|
| 会话事件 | `dsh.session.<user>.<session_id>` | 每条事件一条消息 |
| 平台事件 | `dsh.platform.<event_type>` | 登录、Pod 就绪、任务状态 |
| 审计 | `dsh.audit.<user>` | 可选，与 session 平行 |

`--subjects "dsh.>"` 把所有 `dsh.*` 都收进同一条 stream，方便统一 retention 和备份。

### 5.3 消息格式

**payload 用明文单行 JSONL，不做 zstd 压缩。**

理由：排障时 `nats stream view` 能直接看内容，不用先解压。存储层 JetStream 自己会有压缩，不需要我们提前压。数据量本来就不大，省下的空间不值得用可读性换。

一条消息 = 一行事件，例如：

```json
{"seq":17,"ts":"2026-11-28T10:32:11Z","type":"message","role":"user","content":"只回答两个字：收到"}
```

`seq` 由引擎生成并保证单调递增，用于恢复时校验完整性（JetStream 自己的 stream sequence 是传输序号，不能替代业务序号）。

---

## 六、引擎改造

### 6.1 现状（已实测）

DSH 把会话写在 `DSH_HOME/sessions/<cwd编码>/session-<uuid>/` 下：

- `session.v4.jsonl.zstd` —— append-only 的 zstd 压缩 jsonl 事件流
- `session.lock` —— 单写者锁

另有 `DSH_HOME/storages/session_projcache/` 存投影缓存，可从事件流重建，**不需要持久化**。

### 6.2 改造点一：写入

把"追加写本地文件"换成"publish 到 NATS"：

```
原：append(session.v4.jsonl.zstd, event)
新：publish("dsh.session.<user>.<sid>", event_json)
```

需要处理的三个细节：

1. **顺序保证**：同一 session 的事件必须严格有序。NATS 单 subject 内是有序的，但如果引擎有并发写（比如工具调用回调和主循环同时写），需要引擎侧加序号或串行化。
2. **失败重试**：publish 失败不能丢事件。要么阻塞重试，要么先落本地 WAL 再补发——**这里建议阻塞重试**，因为 NATS 在内网，失败通常意味着网络问题，重试比 WAL 简单。
3. **锁的语义变化**：`session.lock` 原本保证"一个会话同时只有一个写者"。改成 NATS 后，这个保证要由"路由层确保一个 session 只被一个 Pod 处理"来承担——这正好和"一人一 Pod"的设计一致，不需要额外机制。

### 6.3 改造点二：恢复

Pod 启动时（或用户进来时）：

```
1. 按 subject `dsh.session.<user>.<sid>` 从 stream 头部读取全量
2. 校验 seq 连续性（缺号说明有事件没写成功）
3. 在本地 emptyDir 里重建 session.v4.jsonl.zstd（或直接喂给引擎内存）
4. 引擎启动，读到重建后的会话
```

因为 DSH 的事件流是严格追加的，JetStream 按 subject 顺序读回来的顺序天然正确，不需要排序。

### 6.4 已查清：DSH 本来就有可插拔的持久化 seam

**结论先行：不需要 fork 引擎，也不需要打补丁。DSH 内置了后端无关的 session 持久化抽象，第三方后端可以直接实现。**

在源码 `packages/session/` 下确认存在四个包：

| 包 | 角色 |
|---|---|
| `session-persistence` | **服务定义（seam 本身）**，定义 `ctx.sessionPersistence` |
| `session-persistence-jsonl` | 内置后端：每会话一个 `.jsonl.zstd` 日志 |
| `session-persistence-sqlite` | 内置后端：事件存数据库，首次打开时导入 JSONL 历史 |
| `session-format*` / `session-format-v0-to-v1` … `v3-to-v4` | 格式版本与迁移链 |

`session-persistence/README.zh.md` 原文：

> 本包让应用通过**后端无关的 API** 持久存储并恢复会话事件日志……也可以实现具备相同可观察保证的其他后端。
>
> 挂载一个持久化后端即可让会话持久化。后端把自己注册为 `ctx.sessionPersistence`，并把每个已发布会话的实时事件路由进该会话的活跃写句柄；**agent-loop —— 会话在生产环境中的发布点 —— 在发布之前获取每个会话的写句柄，因此组合中的其他部分不变**。
>
> 第三方后端可以直接实现该服务；必须遵守的后端约定见下文。

**这意味着 NATS 后端的正确形态是：新增一个包 `dsh-session-persistence-nats`，实现同一套接口，注册为 `ctx.sessionPersistence`，然后在 profile 的 cordis 配置里替换掉 jsonl 后端。引擎其他部分一行不用改。**

### 6.5 需要实现的接口（已从源码读出）

**`SessionPersistence`（服务级，5 个方法）**

```ts
abstract class SessionPersistence extends Service {
  abstract create(header: SessionHeader, options?): Promise<SessionHandle>
  abstract open(id: SessionId, access: 'read'|'write', options?): Promise<SessionHandle>
  abstract flush(): Promise<void>
  abstract stat(id: SessionId, options?): Promise<SessionPersistenceSnapshot | undefined>
  abstract list(options?): Promise<readonly SessionPersistenceSnapshot[]>
}
```

**`SessionHandle`（会话级，4 个方法 + 4 个只读属性）**

```ts
interface SessionHandle extends AsyncDisposable {
  readonly id: SessionId
  readonly header: SessionHeader
  readonly inheritedEventCount: SessionLogOffset
  readonly access: SessionAccess          // 'read' | 'write'

  read(options?): Promise<SessionHandleReadResult>   // { eventState, events }
  append(events, options?): Promise<void>
  flush(options?): Promise<void>
  close(): Promise<void>
}
```

**必须遵守的四条语义约定**（源码注释明确，是契约不是建议）：

1. **事件从 seq 0 开始严格连续，永不重写。** 撕裂的物理尾部绝不能返回给读方，写路径在首次 append 前要把它截断。
2. **只有 `flush` 是持久性屏障。** `append` 是 best-effort；`flush`（单 handle 或服务级）才承诺落盘。
3. **每个会话每个后端实例内只允许一个写者。** `open(id, 'write')` 要原子地抢占所有权，已有活跃 owner 时抛 `SessionAlreadyOwnedError`。
4. **新鲜度承诺**：`append`/`flush` 一旦 resolve，之后发起的读必须至少看到那个前缀。

**这四条和 NATS JetStream 的语义几乎天然对齐**——JetStream 的 stream 就是连续带序号的持久日志，`publish` 是追加，读方按 subject + sequence 顺序消费。真正要自己实现的只有：header 元数据的存放（JetStream 是消息流，不擅长"每会话一个 header"）、单写者所有权、`stat`/`list` 的快路径。

### 6.6 实现路径

**参考实现直接看 jsonl 后端**，它有完整的落地代码：

- `session-persistence-jsonl/src/index.ts`（80 KB）—— 服务与 handle 的主实现
- `session-persistence-jsonl/src/storage.ts`（24 KB）—— 文件层读写、撕裂尾部处理
- `session-persistence-jsonl/src/lease.ts`（6 KB）—— **单写者租约**，这套逻辑可以直接移植到 NATS 后端
- `session-persistence-jsonl/src/format.ts`（21 KB）—— 格式编解码

**还有契约测试可以直接用**：`session-persistence/tests/contract.ts`（26 KB）+ `storage-contract.spec.ts`（12 KB）。新后端实现完，把这份契约测试跑一遍，就知道是否符合全部语义。

### 6.7 数据结构设计（NATS 后端）

| 数据 | 存哪 | 说明 |
|---|---|---|
| 会话事件 | JetStream subject `dsh.session.<sid>` | 每条事件一条消息，业务 `seq` 在 payload 里 |
| 会话 header | KV bucket `dsh_session_headers`，key = sessionId | JetStream KV，支持 CAS，正好匹配"单写者" |
| 写者所有权 | 同上 KV bucket 的 `owner` 字段 + TTL 心跳 | 租约过期自动释放，避免 Pod 崩溃后永久锁死 |
| 投影缓存 | **不存** | 可从事件流重建，符合"L2 无状态" |

**关键设计选择：subject 里只用 sessionId，不带 user。** 因为 `list()` 要列出"本实例可见的所有会话"，用 user 维度反而要枚举用户；而 header 的 KV 里有 user 信息，过滤在应用层做即可。

### 6.8 工程量估计

| 部分 | 估计 | 说明 |
|---|---|---|
| NATS 部署 + stream 创建 | 半天 | yaml + conf + 验证收发 |
| 后端包骨架 + Service 注册 | 1 天 | 复制 jsonl 包结构，改 package.json |
| `create` / `open` / `close` + 租约 | 2 天 | 参考 lease.ts |
| `append` / `flush` | 1 天 | publish + 确认 |
| `read` / `stat` / `list` | 1 天 | 按 subject 拉取 + KV 查询 |
| 过契约测试 + 修边界 | 2–3 天 | 撕裂尾部、并发、取消、错误路径 |
| **合计** | **约 8–9 人日** | 单人全职两周内 |

**这比"fork 引擎"低了一个数量级。** 而且因为不改引擎本体，升级 DSH 版本时后端包能跟着走，不会变成永久分叉。

### 6.9 前提已验证：profile 可以换掉这个后端

原先担心「profile 能不能把 jsonl 后端换成第三方后端」。查完源码，这条担心不成立，有两条证据。

**证据一：装配点是独立 entry，不是写死的内部依赖。**

`packages/bundle/base/cordis.patch.yml` 第 142–145 行：

```yaml
- id: session-persistence-jsonl
  name: '@deepseek-ai/dsh-session-persistence-jsonl'
  config:
    root: !!js dshHomePath('sessions')
```

有 id、有 name、有 config，和 `agent-default-model` 是同一种结构——而我们已经实测验证过同结构的 entry 可以用 profile patch 覆盖（MiMo 模型名就是这样换掉的）。

**证据二：官方注释明说 patch 层可以覆盖配置。**

同一个文件里，紧跟着 `session-query-sqlite` 那一条的注释原文：

> Deployments enabling content search override `openAt` to `first-search` or `startup` in a **later patch layer (profile cordis.patch.yml or a `--patch` overlay)**, typically with a durable `path`.

这直接说明「bundle 里配的默认值，由 profile patch 或 `--patch` 覆盖」是设计内的正规做法。

**所以替换方式确定：**

```yaml
# profile 的 cordis.patch.yml 里
- id: session-persistence-jsonl
  name: '@deepseek-ai/dsh-session-persistence-nats'
  config:
    servers: ["nats://dsh:密码@nats.dsh.svc:4222"]
    stream: DSH_SESSIONS
    subjectPrefix: "dsh.session"
```

同 id 覆盖 name + config 即可。旧后端的包仍然装着（不动它），只是不被挂载。

**这一条验证的成本是一条 dump-config 命令，现在等于已经拿到了答案。**

---

## 七、与 Pod 生命周期的配合

### 7.1 登录预起流程

```
用户登录（L1）
  → 路由层查该用户是否已有 Pod
  → 无则创建 Pod（带 user 标签、PVC 不需要、emptyDir 即可）
  → Pod 内引擎启动
  → 引擎向 NATS 拉该用户所有 session 元数据
  → 用户进入会话，按 sid 拉具体事件流
```

### 7.2 Pod 重建

```
Pod 挂了 / 节点故障 / 主动升级
  → 新 Pod 在任意节点起来（不再绑节点，因为无状态）
  → 引擎从 NATS 拉回全量
  → 用户无感，最多丢最后几秒未 publish 的事件
```

**这是相对 PVC 方案最大的收益**：不再有"节点故障导致某用户数据不可用"的问题。PVC 方案的 PV 绑在节点上，节点挂了要人工迁移；NATS 方案里 NATS 是单点，但 NATS 挂的是全局而不是单用户。

### 7.3 关于 NATS 单点

NATS 单节点意味着它挂了，**所有用户**都不可用。这是集中式存储的固有代价。

接受它的前提是：NATS 本身极轻（256 MB 内存、无重计算），启动快（秒级），数据在 PVC 文件里，重启即可恢复。它的故障模式是"短暂不可用"而不是"数据丢失"。

如果以后不能接受，才考虑 3 节点集群（`--replicas 3`），但那是另一个量级的运维复杂度，现在不需要。

---

## 八、运维手册

### 每日

不需要任何操作。

### 健康检查（一条）

```bash
curl -s http://nats:8222/healthz    # 返回 ok
curl -s http://nats:8222/varz       # 看 connections / streams / storage
```

### 故障排查顺序

| 现象 | 第一步 |
|---|---|
| DSH Pod 起不来，日志报连不上 NATS | `kubectl get svc -n dsh nats`，`curl nats:4222` 通不通 |
| NATS Pod 起不来 | `kubectl logs -n dsh deploy/nats`，九成是 `/data` 权限或 conf 语法 |
| 会话恢复为空 | `nats stream view DSH_SESSIONS --subject dsh.session.<user>.<sid>` 看有没有数据 |
| 磁盘涨满 | `nats stream report` 看各 subject 占用；`--discard old` 已配，正常情况下会自己滚 |

### 备份（一条命令）

```bash
kubectl exec -n dsh deploy/nats -- tar czf /tmp/nats-backup-$(date +%F).tgz /data/jetstream
kubectl cp dsh/<pod>:/tmp/nats-backup-2026-11-28.tgz ./nats-backup-2026-11-28.tgz
```

JetStream 的 file storage 就是普通目录，整包 tar 即可，不需要逻辑导出工具。

### 扩容

数据量涨到 20 GB 上限之前，改两处：`max_file_store` 调大、stream 的 `--max-bytes` 调大，重启生效。不需要换架构。

---

## 九、风险与未决

| 风险 | 说明 | 应对 |
|---|---|---|
| profile 能否换后端 | 需确认 `session-persistence-jsonl` 可被 patch 替换 | **动手前先做**，一条 dump-config 就能验，成本极低 |
| 并发写顺序 | 工具调用回调与主循环可能并发写同一 session | 引擎侧已保证单写者（seam 契约第 3 条）；后端只需保证 publish 串行 |
| NATS 单点 | 挂了全体不可用 | 接受（轻量、秒级恢复、数据不丢）；后期可扩集群 |
| emptyDir 大小 | 恢复时要把全量事件拉到 Pod 本地 | 给 emptyDir 设 `sizeLimit`，防大会话撑爆节点 |
| 与 LibreChat 的会话 ID 映射 | L1 的会话标识和 DSH 的 session_id 需要对应 | 在路由层维护映射表 |
| 后端包随版本升级 | DSH 升级可能改 seam 接口 | 有契约测试兜底，升级时跑一遍就知道能不能跟 |

---

## 十、实施顺序（一步到位，不分阶段）

1. **验证 profile 能换后端**：`--dump-config` 定位 `ctx.sessionPersistence` 的 entry，确认能用 patch 替换 jsonl 后端。**一条命令，先做这个。**
2. **部署 NATS**：yaml + conf + stream，验证 `nats stream view` 能收发
3. **搭后端包骨架**：`dsh-session-persistence-nats`，复制 jsonl 包的目录结构与 package.json，实现 `SessionPersistence` 五个方法（先让 `create`/`open`/`close` 通）
4. **实现租约与单写者**：参考 `session-persistence-jsonl/src/lease.ts`，走 JetStream KV 的 CAS
5. **实现 append/flush**：publish + pubAck 确认
6. **实现 read/stat/list**：按 subject 拉取 + KV 查询
7. **跑契约测试**：`session-persistence/tests/contract.ts`，修到全绿
8. **装进 profile 验证**：删 Pod → 新 Pod 起 → 会话完整恢复
9. **接路由层**：登录预起、会话 ID 映射

第 1 步只花一条命令的时间，但它决定后面 8 步能不能成立。**先做它，再动手写代码。**
