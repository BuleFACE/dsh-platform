# 取证 D：会话 append / flush 语义 + checkpoint + 优雅退出

- 取证基线：`SRC = D:\DoubaoRepo\DSHAgent\_probe\dsh-src-0.2.3-alpha.2\`（0.2.3-alpha.2）；下文 `文件:行号` 均相对 SRC。
- 参照运行体：`D:\DoubaoRepo\DSHAgent\runtime\.dsh-home\sessions\`（0.2.1-rc.3，版本不同，仅作量级参照，结论不外推）。
- 判定四档：成立 / 部分成立 / 不成立 / 未证实。本次为只读核查，未修改任何文件。
- 取证日期：2026-11-27（UTC+8）。

## 1. 写入语义：append 做什么、flush 做什么、返回什么

| 断言 | 判定 | 证据（文件:行号 + 逐字摘录 ≤1 行） | 一句话结论 |
|---|---|---|---|
| append 在 seam 语义上**允许后端缓冲**，不保证返回即落盘 | 成立 | `packages/session/session-persistence/src/handle.ts:88-91`：`Persistence is best-effort: on resolution the batch is accepted, ordered, and visible to reads … but only a resolved flush promises it survives a crash — a backend may buffer or batch physical writes behind append.` | seam 层 append 是"批次被接收并对本实例读可见"，耐久性留给 flush。 |
| append 返回 `Promise<void>`，无结果对象 | 成立 | `packages/session/session-persistence/src/handle.ts:97`：`append(events: readonly SessionEvent[], options?: SessionHandleAppendOptions): Promise<void>` | 调用方拿不到写入偏移/句柄状态以外的返回值。 |
| flush 语义是"耐久性屏障"（durability barrier），不是广义 fsync 抽象 | 成立 | `packages/session/session-persistence/src/handle.ts:99-104`：`The durability barrier — the one operation that promises storage: on resolution every acknowledged append is durable and the session is materialized for other processes; … a backend whose append already persists on resolution treats this as materialize-if-needed.` | flush = 保证已确认 append 持久化并对其他进程可见；后端可把它降级为"按需物化"。 |
| flush 返回 `Promise<void>` | 成立 | `packages/session/session-persistence/src/handle.ts:109`：`flush(options?: SessionHandleFlushOptions): Promise<void>` | 同上，屏障完成/拒绝，无数据返回。 |
| 服务级 `flush()` 是对本实例所有活动写句柄的一次性屏障 | 成立 | `packages/session/session-persistence/src/index.ts:199-210`：`Flush every active write handle owned by this service instance in one durability barrier … abstract flush(): Promise<void>` | 整服务排空靠这一个方法；无后台周期触发。 |
| JSONL 后端：显式 append 路径直接走持久化链；路由进来的 live 事件先进 200ms 缓冲 | 成立 | `packages/session/session-persistence-jsonl/src/storage.ts:191-199`：`async append(…) { … const batch = materializeAppendBatch(events) … await this.persistContiguous(batch) }`；`storage.ts:37`：`export const LIVE_WRITE_BATCH_MAX_DELAY_MS = 200`；`storage.ts:278-285`：`enqueueLive(…) { this.buffered.push(…) … this.batchTimer = setTimeout(… this.drainLive() …, LIVE_WRITE_BATCH_MAX_DELAY_MS) }` | 两条入口：句柄 append 即时入链；会话事件经 `session/event` 路由，按 200ms 批次缓冲。 |
| JSONL 后端 flush 在已物化日志上退化为 no-op（append 返回即耐久） | 成立 | `packages/session/session-persistence-jsonl/src/storage.ts:207-215`：`flush(…) { … if (this.state.materialized) return // appends are durable on resolution … }` | 对已落盘会话，flush 不做额外 fsync；只对空会话补写 header 物化。 |

## 2. JSONL 写入的原子性：一次 write 一条行还是批量；有无 fsync；有无 tmp+rename

| 断言 | 判定 | 证据（文件:行号 + 逐字摘录 ≤1 行） | 一句话结论 |
|---|---|---|---|
| 写入粒度是**整批一次写入**，不是逐事件一行一写 | 成立 | `packages/session/session-persistence-jsonl/src/index.ts:1529-1535`：`appendLines(…) { const path = logPath(…) … const content = this.compression === 'none' ? header + body : this.compressBody(body) …`；批次体 `eventLines(events).join('\n')`（`:1502`/`:1509`） | 一个批次合并成一次文件写入；事件在批次内排序。 |
| 每批次一次 `writeFile` + 一次 `sync()`（fsync） | 成立 | `packages/session/session-persistence-jsonl/src/index.ts:1537-1548`：`const handle = await open(path, 'a') … await handle.writeFile(content, { flush: true }) … await handle.sync()`；失败回滚 `open(path, 'r+') → truncate(before) → sync()`（`:1546-1548`、`:1559-1567`） | 每批次落盘后 fsync；写失败按写入前字节长截断回滚。 |
| append 路径**没有 tmp+rename**；tmp+verify+link 仅用于首次物化/整文件迁移 | 成立 | `packages/session/session-persistence-jsonl/src/index.ts:1415-1459`：`Publish via link()+unlink(), NOT rename() … await rm(tmp, …)`（物化/迁移路径）；append 路径 `:1531-1548` 无 tmp 文件 | 追加靠 `'a'` 模式 + 截断回滚兜底；原子交换只在整文件重写时出现。 |
| 跨进程追加无额外原子栅栏（锁失效退化场景） | 成立 | `研究记录-20261126/会话存储与执行器可行性-验证记录-20261127.md:331`：`追加是 'a' 模式 + 整批 writeFile，批次之间无跨进程原子栅栏 … 本路径无 rename 兜底。` | 同机咨询锁有效时单写者；锁被绕过后存在行/帧交错可能，源码未加防护。 |

## 3. zstd 压缩位置：版本文件、何时压缩、压缩后能否追加

| 断言 | 判定 | 证据（文件:行号 + 逐字摘录 ≤1 行） | 一句话结论 |
|---|---|---|---|
| 默认压缩模式为 zstd | 成立 | `packages/session/session-persistence-jsonl/src/index.ts:82`：`const DEFAULT_COMPRESSION: JsonlCompression = 'zstd'`；取值 `:377`：`this.compression = config.compression ?? DEFAULT_COMPRESSION` | 不配置即 zstd；可选 `none`。 |
| 会话文件按格式版本分文件：`session.vN.jsonl[.zstd]` | 成立 | `packages/session/session-persistence-jsonl/src/format.ts:58-60`：`session.${version}.jsonl`（zstd 追加 `.zstd` 后缀）；旧代际与当前代际并存于会话目录，迁移发布 successor 后旧文件保留（`packages/session/session-persistence-jsonl/src/generation.ts:633-652`；`index.ts:153` 注释 `A migrated historical generation retained until an explicit write open publishes it.`） | vN 是格式版本号，不是 checkpoint 快照号；历史代际不随追加删除。 |
| 压缩模型是**拼接帧容器**：每批一个 zstd 帧，追加新帧无需解压历史 | 成立 | `packages/session/session-persistence-jsonl/src/zstd.ts:3-4`：`The backend owns a concatenated-frame container so it can append and recover batches without exposing compression mechanics through the persistence seam.`；`index.ts:1497` header 帧、`:1509` body 帧 `compressZstdFrame(body)` | 尾追加 = 末尾再加一帧；已有帧不解压、不重写。 |
| 整文件解压重写只发生在格式版本迁移（vN→vN+1） | 成立 | `packages/session/session-persistence-jsonl/src/index.ts:1388-1459`：迁移产物写 tmp → 校验 → link 发布；`packages/session/session-persistence-jsonl/src/generation.ts` 迁移全程 | 日常 append 不触发整文件重写；周期 checkpoint 的本地成本是"新帧压缩 + 尾追加"，量级低。 |

## 4. 事件体量：单事件多大、会话典型多大、有无实测数字

| 断言 | 判定 | 证据（文件:行号 + 数字） | 一句话结论 |
|---|---|---|---|
| 三份项目文档中**没有**单事件字节数、没有会话 JSONL 明文大小实测 | 未证实 | 已逐段检索 `会话存储与执行器可行性-验证记录-20261127.md`（KB/MB/字节/大小/RSS/事件）、`base引擎实施方案-20261127.md`、`V1-物化耗时与git存储-验证记录.md`：无会话日志字节口径 | 设计稿若引用"单事件/单会话大小"，当前库内无实测依据，属待补测项。 |
| 文档唯一内存数字是引擎进程 RSS，不是会话文件 | 成立 | `研究记录-20261126/base引擎实施方案-20261127.md:191`：`单引擎 Node RSS 估 300–500 MB（base 101 插件 + 预设 20 余）` | 300–500 MB 是进程常驻内存，不能当作 flush 传输量。 |
| 文档唯一磁盘数字是插件安装 footprint，不是会话日志 | 成立 | `研究记录-20261126/V1-物化耗时与git存储-验证记录.md:22`：`node_modules 34,083,382 B（32.50 MiB）/ 4194 文件`；`base引擎实施方案-20261127.md:224`：`4194 文件 / 34 MB（V1 实测）` | 34 MB 是依赖安装量，与会话 JSONL 体积无关。 |
| 本机参照体（0.2.1-rc.3，版本差异声明）：21 个会话日志，压缩后 13.0–69.9 KB | 部分成立 | 本机实测：`runtime\.dsh-home\sessions\**\session.v4.jsonl.zstd`，n=21，长度区间 13.0 KB–69.9 KB（最大 71,552 B）；node 22 zlib 按帧解码仅取到首帧（243 B / 1 事件），**明文大小与事件条数未取得** | 压缩后量级可参照为十 KB 级；明文量级、单事件字节在本基线无实测，不得外推到 alpha.2。 |

## 5. DSH 有没有 checkpoint 概念；`packages/compaction` 是压缩上下文还是压缩文件

| 断言 | 判定 | 证据（文件:行号 + 逐字摘录 ≤1 行） | 一句话结论 |
|---|---|---|---|
| DSH **无原生周期 checkpoint 机制**（既无"每 N 条事件"也无"每 30 秒"定时器） | 成立 | `packages/` 全量检索：session 包内 `setInterval` 零命中；持久化侧唯一定时器是 LiveWriteBuffer 的 200ms 批次窗（`session-persistence-sqlite/src/buffer.ts:42`；jsonl `storage.ts:37`） | 周期落盘/WAL 式 checkpoint 在源码中不存在，若设计需要须自研。 |
| 现有 `session-checkpoint-policy` 是"语义边界触发的 flush"，不是定时器、不是快照 | 成立 | `packages/session/session-checkpoint-policy/src/index.ts:1-12`：在 LLM 调用前、工具派发前、下一 pre-step 前调用 `ctx.sessions.flush(session)`；`packages/core/session/src/index.ts:1088-1101`：`sessions.flush(session)` 分发 `session/flush` 事件 | 它是 turn/tool 边界上的主动屏障，粒度挂在对话步骤上，不挂在时间或事件计数上。 |
| `packages/compaction` 压缩的是**上下文**（旧对话摘要成一条消息），会话日志全量保留 | 成立 | `packages/compaction/compaction/README.zh.md:12`：`较早历史压缩成一条摘要消息 … 被遮蔽的内容仍保留在会话日志中`；`:36`：`所选较早范围的对话会被替换为一条摘要消息` | compaction 是上下文治理，与文件压缩/持久化快照不是一回事。 |
| compaction 内部的 "checkpoint" 只是摘要消息标记 | 成立 | `packages/compaction/compaction/src/checkpoint.ts:7-11`：压缩后写入的 summary / checkpoint 消息 kind 定义 | 该 checkpoint 是消息层标记，不产生独立快照文件。 |
| 另有一处 "checkpoint" 指投影缓存文档，非持久化快照 | 成立 | `packages/bundle/base/cordis.patch.yml:195`：`one version-stamped checkpoint document per session`（session-projection-cache 读模型缓存） | 缓存快照与会话耐久日志无关。 |

## 6. D8 前提复核：remote 后端下是粒度问题还是快照问题；seam 是否给"追加对象"留口子

| 断言 | 判定 | 证据（文件:行号 + 逐字摘录 ≤1 行） | 一句话结论 |
|---|---|---|---|
| seam 的写原语只有两个：`create`（建会话，可带父前缀继承）与 `handle.append(批次)`；**没有整对象覆盖/替换方法** | 成立 | `packages/session/session-persistence/src/index.ts:180`：`abstract create(header: SessionHeader, options?): Promise<SessionHandle>`；`handle.ts:97`：`append(events: readonly SessionEvent[], …): Promise<void>`；seam 其余方法为 `open/stat/list/flush/close`（`index.ts:197,210,226,233`） | 接口形态天然是追加模型；不存在"整份 JSONL 覆盖写"的 seam 方法。 |
| `open` 的 mode 只有 `read` / `write` 所有权，没有"追加模式"语义位 | 成立 | `packages/session/session-persistence/src/index.ts:191,197`：`access - 'read' or 'write'`；`abstract open(id: SessionId, access: SessionAccess, …)` | 追加能力由 append 批次契约承载，不靠打开模式区分。 |
| 事件序号连续、已提交事件永不重写；seam 不允许后端回改历史 | 成立 | `packages/session/session-persistence/src/handle.ts:86-88`：`The first event's seq MUST equal the stored next-seq; committed events are never rewritten.` | 远端后端若要做快照/全量重传，是后端实现选择，不是 seam 要求。 |
| 当前 SRC 内持久化后端仅 jsonl 与 sqlite，**无 remote/网络后端** | 成立 | `packages/session/` 目录：`session-persistence-jsonl`、`session-persistence-sqlite` 两个后端；无 http/remote/network 实现 | "服务端承接追加还是整对象覆盖"在现有代码里无先例，属自研后端设计决策。 |
| 结论：remote 下首先是**追加粒度**问题（按 turn / 按事件批），快照是备选而非 seam 约束 | 部分成立 | 接口已留追加口子（append 批次 + 单写者所有权）；但传输原语（逐批 RPC 还是整对象 PUT）seam 未定义，见 `index.ts:168-172` create 允许后端"share the parent's stored prefix or copy it" | 若自研后端只能整对象 PUT，则每次 flush 要重传整份会话；seam 不强制如此，但也没提供远端追加通道。 |

## 7. 优雅退出：有无 SIGTERM / beforeExit / graceful 处理；退出时有无 flush 钩子

| 断言 | 判定 | 证据（文件:行号 + 逐字摘录 ≤1 行） | 一句话结论 |
|---|---|---|---|
| CLI 注册了 SIGTERM / SIGINT 监听，触发中断退出 | 成立 | `apps/cli/src/profile-boot.ts:317-318`：`process.on('SIGTERM', () => { interrupt(0) })`；`process.on('SIGINT', () => { interrupt(130) })`；`interrupt → shutdown.interrupt(code)`（`:308-311`） | 信号只做"中断 + 走 dispose"，没有独立的停接新 turn 逻辑。 |
| 退出控制器内部 grace 仅 **5 秒**，超时 `process.exit` 强退 | 成立 | `apps/cli/src/process-shutdown.ts:4`：`const PROCESS_SHUTDOWN_TIMEOUT_MS = 5_000`；`:33-41`：超时后 `process.exit(code)` | 进程级兜底超时是 5s，与容器级 60s 是两层，不能混用。 |
| dispose 路径只做 `fiber.dispose()` + proxy 释放，**无显式 `sessions.flush()` 调用** | 成立 | `apps/cli/src/profile-boot.ts:293-300`：`const dispose = … for (const release of [() => app.current?.fiber.dispose(), disposeProxy]) { await release() }`；同文件 `flush`/`sessions.` 检索零命中 | 退出没有先排空所有会话再退出的显式屏障调用。 |
| 持久化侧兜底：fiber 卸载 effect 关闭全部开句柄；写句柄 close 先 drain 路由缓冲 | 成立 | `packages/session/session-persistence-jsonl/src/storage.ts:548-561`：`install(ctx) … yield async () => { for (const handle of [...openHandles]) await handle.close() }`；`storage.ts:227-244`：`close() { for(;;) { await this.drainLive() … } }`；`session/disposed` 触发 final drain（`:575-581`） | 缓冲事件靠句柄 close 排空；此路径受 5s 控制器超时约束。 |
| 生产代码无 `beforeExit`、无 `process.on('exit')` 持久化 flush | 成立 | `packages/` 检索：生产命中仅 `subprocess/subprocess-local/src/output.ts:53`（无关监听），其余均在 `tests/`；无 `beforeExit` 生产监听 | 不存在退出前异步 flush 的 Node 生命周期钩子。 |
| 桌面版：父进程 IPC 发 `shutdown`，10s 内未退出 → SIGTERM → 再 5s → SIGKILL | 成立 | `apps/desktop/src/host-process.ts:384-390`：`child.send({ type: 'shutdown' }) … const graceful = await exitsWithin(exited, 10_000) … child.kill('SIGTERM') … exitsWithin(exited, 5_000) … child.kill('SIGKILL')` | 桌面父侧 grace 分层：10s 软等待 → SIGTERM → 5s 后 SIGKILL。 |
| 桌面子进程收到 shutdown 后复用同一 shutdown 控制器 dispose | 成立 | `apps/desktop-host/src/index.ts:73-84`：`stop() { … await running?.shutdown.shutdown(0) … await send({ type: 'shutdown-complete' }) … process.exit() }`；`:87`：`if (message.type === 'shutdown') { void stop(); return }` | 子进程退出语义与 CLI 同构，无额外 flush 钩子。 |
| 判定："SIGTERM → 停接新 turn → 显式 flush" 属**需自研** | 成立 | 现有链路：信号 → interrupt → dispose → fiber.dispose → 句柄 close drain；无"停止接收新 turn"阶段，无统一 flush 屏障 | 引擎自身不保证退出前排空，设计稿的优雅退出流程要在这层补齐。 |

## 8. `terminationGracePeriodSeconds=60s` 与 flush 量级的关系（含估算标注）

| 断言 | 判定 | 证据（文件:行号 + 数字） | 一句话结论 |
|---|---|---|---|
| 本地落盘量级：单批次 KB 级写 + fsync，本地 flush 不构成秒级瓶颈 | 成立 | 写入路径 `index.ts:1537-1548`（一次 writeFile + 一次 sync）；参照体压缩后单会话 13.0–69.9 KB（见第 4 条，rc.3） | 本地磁盘 flush 对 KB 级会话是亚毫秒–毫秒级量级。 |
| 上传耗时（**估算**，无实测带宽/明文大小支撑）：明文按压缩后 13–70 KB 放大 3–5× 粗估 50–350 KB；100 Mbps（≈12.5 MB/s）传 350 KB ≈ 0.03 s，千兆 ≈ 0.004 s | 部分成立 | 基数见第 4 条（压缩后实测、明文未测）；带宽为局域网典型值假设 | 字节传输在 60s 内宽裕；真实瓶颈更可能是每批次 RTT/请求数与排队等待，而非数据量。 |
| 60s 不够的数值条件（**估算**） | 未证实 | ① 后端只能整对象覆盖，且长会话明文达数 MB–数十 MB、多会话并发 drain；② 网络拥塞/断连重试放大；③ flush 需等待在途 turn / LLM / 工具完成，排队时间计入 grace；④ 进程内部 5s 控制器先于容器 60s 到期强退（`process-shutdown.ts:4`），K8s 的 60s 覆盖不到被 5s 杀掉的 dispose | 60s 是否够用取决于传输模型（追加 vs 整传）、并发会话数与在途工作量；当前库内无实测可背书。 |
| 设计稿"硬杀最多丢一个窗口"对应的内存窗口是 200ms LiveWriteBuffer | 成立 | `storage.ts:37`：`LIVE_WRITE_BATCH_MAX_DELAY_MS = 200`；缓冲内容 `storage.ts:279`：`this.buffered.push(structuredClone(event))` | 已 append 入链的批次在本后端返回即耐久；易失面只有未排空的 200ms 缓冲，与"30s checkpoint"不是同一个窗口。 |

## 被推翻的断言候选

1. **"DSH 已有周期 checkpoint（每 N 条事件或每 30 秒）"** —— 不成立。源码无定时器驱动的会话持久化 checkpoint；唯一相近物是 `session-checkpoint-policy` 的对话边界 flush（`session-checkpoint-policy/src/index.ts:1-12`），粒度挂在 turn/tool 上。周期 checkpoint 需自研。
2. **"flush 就是 fsync"** —— 部分成立。seam 把 flush 定义为 durability barrier 抽象；JSONL 后端在已物化日志上 flush 退化为 no-op（`storage.ts:211`），不保证每次 flush 都触发额外 fsync。
3. **"zstd 压缩后不能追加，必须解压重写"** —— 不成立。拼接帧容器支持尾追加新帧（`zstd.ts:3-4`）；整文件解压重写仅发生在格式版本迁移（`index.ts:1388-1459`）。
4. **"60s grace 主要花在会话数据传输上"** —— 部分成立 / 证据不足。参照体压缩后会话为十 KB 级，但明文大小、单事件字节、局域网实测带宽均缺；传输量级无法用现有库内数字背书。
5. **"引擎退出自带 SIGTERM flush 钩子"** —— 不成立。信号路径只做 dispose（`profile-boot.ts:317-318, 293-300`），无显式 `sessions.flush()`；缓冲靠句柄 close 排空，进程内部 5s 强退。
6. **"checkpoint 就是 compaction（压缩上下文）"** —— 不成立。compaction 是旧对话摘要成一条消息、日志全量保留（`compaction/README.zh.md:12,36`），与文件快照/周期落盘无关。
7. **"seam 要求远端后端整对象覆盖写会话"** —— 不成立。seam 写原语仅 create + append 批次（`index.ts:180`、`handle.ts:97`），无整对象替换方法；整对象重传是后端实现选择。

## 遗留未测项

- 单事件明文字节数、长会话明文 JSONL 大小：alpha.2 基线未实测（源码树无 node_modules，本机参照体为 0.2.1-rc.3 且 zstd 多帧未完整解码）。
- remote/网络持久化后端在 SRC 中不存在，其追加协议、租约与重试行为均无源码先例可核。
