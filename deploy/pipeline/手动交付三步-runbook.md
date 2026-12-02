# 23 批 · 《手动交付三步》Runbook（Gitee Go 云端构建 → VM 手动部署）

适用：组织方拍板的「公网云端构建集群＋手动下载部署」形态。前置：门2 推送清单已审批、Gitee Go 已开通、`.workflow/dsh-build.yml`（由 `deploy/pipeline/dsh-build.gitee-go.draft.yml` 落位）已首跑成功并产出制品 `dsh-images-<TAG>.tar.gz`。

约定：VM＝`raticat@192.168.66.10`（密钥 `~/.dsh-secrets/id_ed25519_dsh` 免密）；VM 局域网 registry＝`192.168.66.10:30002/myapps`；k3s 部署清单＝`deploy/k8s/23-available-set.yaml`（namespace dsh23，portal NodePort 30180）。

## 第一步 · 下载镜像制品（联网机或 VM 直接下载）
方式 A（VM 直接下载，推荐，少一次落盘搬运）：
```bash
# 在 Gitee 网页制品页复制「下载链接」（带临时签名）后，在 VM 上：
curl -L -o ~/dsh-images.tar.gz "<制品下载链接>"
```
方式 B（办公联网机下载后 scp 到 VM）：
```bash
# 浏览器下载 dsh-images-<TAG>.tar.gz 后：
scp -i ~/.dsh-secrets/id_ed25519_dsh ./dsh-images-<TAG>.tar.gz raticat@192.168.66.10:~/
```
校验（可选）：与制品页显示的 SHA256 比对 `sha256sum ~/dsh-images*.tar.gz`。

## 第二步 · VM 上 docker load（或直 pull）并推入局域网 registry
```bash
ssh -i ~/.dsh-secrets/id_ed25519_dsh raticat@192.168.66.10
gunzip -c ~/dsh-images.tar.gz | docker load
# load 输出示例：Loaded image: dsh/platform-core:<TAG>（三行）
TAG=<实际TAG>
for n in platform-core dsh-engine-bridge portal; do
  docker tag dsh/$n:$TAG 192.168.66.10:30002/myapps/$n:$TAG
  docker push 192.168.66.10:30002/myapps/$n:$TAG
done
docker images | grep $TAG   # 确认三镜像已带 30002 标签
```
两种路径取舍（为何经 30002 中转，而不直接喂给 k3s）：
- **路径 1（推荐）：docker load → push 30002 → k3s 正常拉取**。优点：k3s 走标准 imagePull 流程（imagePullPolicy/回滚/多副本都正常）；镜像有版本化仓库可复用；无需 sudo。缺点：多一次 push（局域网内秒级~分钟级）。
- 路径 2（备选）：`sudo k3s ctr images import -` 直入 containerd，跳过 registry。优点：省一次推送。缺点：需要 sudo 口令（本批纪律：raticat sudo 需口令，不预存）；镜像不进仓库、无版本台账；节点重装即失；tag 相同但内容漂移时 k3s 可能不拉新（IfNotPresent）。仅应急使用。
- 若组织方未来提供 VM 可直接 pull 的公网仓库，可省掉制品下载：VM `docker pull <公网仓库>/dsh/<name>:<TAG>` 后仍按路径 1 转推 30002。

## 第三步 · kubectl apply 部署可用集
```bash
# 在 VM 上（kubectl 免 sudo）。清单从本仓 deploy/k8s/23-available-set.yaml 同步（git 审批后 pull，或 scp）。
cd ~/dsh23-src   # 或清单所在目录
kubectl apply -f deploy/k8s/23-available-set.yaml
# 部署期随机 Secret（git 内仅 CHANGE_ME 占位；真实值只存在于集群，不落盘不回显）
JWT=$(openssl rand -hex 32); JWTR=$(openssl rand -hex 32); CK=$(openssl rand -hex 32); IV=$(openssl rand -hex 16)
IT=$(openssl rand -hex 16); C7=$(openssl rand -hex 16); AD=$(openssl rand -hex 16)
kubectl -n dsh23 create secret generic dsh-tokens --from-literal=INTERNAL_TOKEN=$IT --from-literal=C7_TOKEN=$C7 --from-literal=ADMIN_TOKEN=$AD --dry-run=client -o yaml | kubectl apply -f -
kubectl -n dsh23 create secret generic portal-auth --from-literal=JWT_SECRET=$JWT --from-literal=JWT_REFRESH_SECRET=$JWTR --from-literal=CREDS_KEY=$CK --from-literal=CREDS_IV=$IV --dry-run=client -o yaml | kubectl apply -f -
# 清单镜像 tag 与制品 TAG 对齐（二者不同则先改清单或用 kubectl set image）
kubectl -n dsh23 set image deployment/platform-core platform-core=192.168.66.10:30002/myapps/platform-core:$TAG
kubectl -n dsh23 set image deployment/platform-core ensure-nats-stream=192.168.66.10:30002/myapps/platform-core:$TAG
kubectl -n dsh23 set image deployment/portal portal=192.168.66.10:30002/myapps/portal:$TAG
kubectl -n dsh23 rollout restart deployment platform-core portal
for d in nats mongo platform-core portal; do kubectl -n dsh23 rollout status deployment/$d --timeout=420s; done
kubectl -n dsh23 get pods -o wide && kubectl -n dsh23 get svc
# 验证
curl -sS -m 8 -o /dev/null -w "PORTAL_HEALTH_HTTP=%{http_code}\n" http://192.168.66.10:30180/health
```
入口：`http://192.168.66.10:30180/`（登录/注册）、`/api/dsh-chat/`（聊天）、`/dsh-admin`（管理）。30080 为 VM 既有 market-site，勿占用。

## 回滚
`kubectl -n dsh23 rollout undo deployment/<name>`（registry 保留旧 tag 即可回退）；或 `kubectl set image` 指回旧 TAG。

## ACR 登录取证与拉取（24b 新增 · Gitee Go build@docker 首跑成功后执行）
前置：① ACR 个人版已建三个私有仓库 `dsh-agent/platform-core`、`dsh-agent/engine-bridge`、`dsh-agent/portal`
（r10 口径：云流水线仅构 platform-core/engine-bridge 两镜像；portal 步骤因嵌套仓源码不在主仓已撤，
portal 镜像继续 VM 本地构建推 30002，故下述拉取循环的 portal 对跳过 ACR、直接用 30002 本地产物）；② Gitee Go 控制台已配加密变量 `DOCKER_REGISTRY`（=crpi-93ikroyfx4jxaoyi.cn-beijing.personal.cr.aliyuncs.com）、`DOCKER_USERNAME`（=buleface）、`DOCKER_PASSWORD`（组织方自填 ACR 固定密码）；③ 流水线首跑成功并回传三镜像引用（tag 形如 `<commit前8位>-<构建号>`）。

VM 侧登录（凭据只 source 自仓外 creds.env，`--password-stdin`，不落命令行/shell 历史/日志）：
```bash
source /path/to/creds.env   # 仓外凭据文件，含 ACR_PASSWORD；路径不写入本 runbook
echo "$ACR_PASSWORD" | docker login --username buleface --password-stdin crpi-93ikroyfx4jxaoyi.cn-beijing.personal.cr.aliyuncs.com
# 预期输出 Login Succeeded；凭据只落 VM 本机 ~/.docker/config.json
```
查询最新 tag（r11 实测云 tag 形态为 `v<构建号>`，非 commit 前缀形态）：
registry API 直连 basic auth 返回 401 UNAUTHORIZED（ACR 走 token 换票）：先 `curl -s -D - -o /dev/null https://$ACR/v2/`
取 `WWW-Authenticate` 的 realm/service，再 `curl -s -u 用户:密码 "$REALM?service=$SERVICE&scope=repository:dsh-agent/<组件>:pull"` 换 bearer，
最后 `curl -s -H "Authorization: Bearer $TOK" https://$ACR/v2/dsh-agent/<组件>/tags/list`；密码经 stdin/600 临时文件即用即删。
（亦可用 `docker manifest inspect $ACR/dsh-agent/<组件>:v<N>` 逐号探测，凭据取自 VM docker config。）

拉取 → retag → push 30002（或 k3s ctr import）：
```bash
ACR=crpi-93ikroyfx4jxaoyi.cn-beijing.personal.cr.aliyuncs.com
TAG=v<构建号>   # r11 实测形态；retag 到 30002 时建议加来源前缀，如 24-gitee-<N>
# 注意：30002 侧历史仓库名 engine-bridge 为 dsh-engine-bridge，retag 按现网名
for pair in "platform-core:platform-core" "engine-bridge:dsh-engine-bridge" "portal:portal"; do
  c=${pair%%:*}; local_name=${pair##*:}
  docker pull "$ACR/dsh-agent/$c:$TAG"
  docker tag  "$ACR/dsh-agent/$c:$TAG" "192.168.66.10:30002/myapps/$local_name:acr-$TAG"
  docker push "192.168.66.10:30002/myapps/$local_name:acr-$TAG"
  # k3s 直接导入备选：docker save "$ACR/dsh-agent/$c:$TAG" | sudo k3s ctr images import -
done
```
取证要求：`Login Succeeded` 行与镜像 digest 落 `logs/`（不含任何凭据）；随后按上文 `kubectl set image` 步骤滚动并验证 30180。
演练实录：`logs/24-gitee-go-delivery-drill.log`（2026-12-02 ① 收尾演练：login→tag 查询→pull/retag/push 30002→set image→rollout→30180 health→聊天页截图）。

## 首跑后密码泄漏核验（24c 插单新增 · 组织方触发首跑后立即执行）
背景：组织方实证 Gitee Go 控制台仅有「通用变量」，无独立加密变量入口；官方文档（参数设置/高级设置/镜像构建插件页）均未承诺通用变量在构建日志中脱敏。
步骤：
1. 首跑结束后，组织方打开该次构建的完整运行日志，搜索 ACR 固定密码明文（可用密码前 3 位检索）与 `docker login` 命令行回显。
2. **若发现明文回显** → 立即：① ACR 控制台轮换固定密码；② 更新 Gitee 通用变量 DOCKER_PASSWORD；③ 在批次报告记录泄漏结论与时间线；④ 检查该仓库构建日志的可见范围（私有仓仅成员可见，风险相应降级但仍须轮换）。
3. 若未回显 → 在报告记录「首跑日志未见密码明文」结论，仍建议每 90 天轮换 ACR 固定密码。
4. 变量填写位置（组织方描述口径）：流水线编辑页 → 变量/参数配置区（可视化编辑界面「流水线级参数」处）定义 DOCKER_REGISTRY、DOCKER_USERNAME、DOCKER_PASSWORD 三个通用变量；若编辑界面出现「保密/敏感/加密」勾选项，务必勾选。yml 侧引用方式不变（${DOCKER_*}）。

## 增量交付与回滚（25 批常态 B · VM 一键脚本）
脚本：VM `/home/raticat/dsh-update.sh`（chmod 700；凭据零硬编码，source `~/.dsh-secrets/acr.env` 600 仓外文件）。
用法：`dsh-update.sh <组件:tag>`（tag 为 ACR 云构 tag，如 `v12`；脚本自动 retag 为 30002 的 `24-gitee-<N>`）。
流程：ACR login(--password-stdin) → pull `dsh-agent/<组件>:<tag>` → retag/push 30002 → kubectl set image → rollout status(300s) → 30180 /health 200。
组件映射：platform-core→deployment platform-core（platform-core＋ensure-nats-stream 双容器）；engine-bridge→deployment engine-bridge（容器 engine-bridge；ark-shim 侧车不动）；portal→deployment portal（**替换线上 portal 需另排同步验证窗口，脚本可用但执行需授权**）。
回滚：脚本失败时打印 `PREV_IMAGE` 与两条回滚命令（`kubectl -n dsh23 set image … =<PREV>` 或 `kubectl -n dsh23 rollout undo deployment/<name>`）；30002 旧 tag 保留不删，可直接 set image 指回。
常态节奏（组织方 2026-12-02 定）：VM 常态运行；增量以 feat/ 分支推 gitee → 流水线自动构建（triggers prefix feat/）→ 镜像入 ACR → 本脚本拉取滚动 → 30180 可见。

## 自动同步与回滚（26 批 · VM 定时同步器）
25 批的手工 `dsh-update.sh <comp:tag>` 保留为单组件更新底座；26 批在其上加定时闭环，脚本与 systemd 单元见仓内 `deploy/vm/`（安装位、契约、命令、排障见 `deploy/vm/README.md`）：
- `dsh-sync.sh` 由 `dsh-sync.timer` 每 2 分钟触发：flock 防重入 → 逐组件解析目标 tag（CLI 覆盖 > `targets.env` hold/显式 tag > ACR 按镜像构建时间发现最新）→ 防回退闸（候选 `created` 不晚于基线即跳过）→ 同 tag 跳过不重启 Pod → 新 tag 调 `dsh-update.sh`；失败自动 `rollout undo`，`pinned` 回退上一成功 tag，台账落 `~/dsh-sync/state.json`。
- 发现口径：GitHub Actions run_number 从 1 重新计数，**编号大小 ≠ 新旧**；取 manifest → config blob 的 `created` 降序选最新，序号仅同 `created` 时 tie-break。
- ACR 不可达 / 凭据失效时保持现状：不升级、不 undo、不误判失败。
- `dsh-rollback.sh <comp> [tag]`：无 tag 退回上一成功 tag（或 `rollout undo`）；`vN` 走 ACR 全链路；其余按 30002 现存镜像直接回退。回滚成功后同步收敛期望态：默认置 `hold`、显式 `vN` 钉 `vN`，并写 10 分钟短期抑制，避免 timer 下一轮又把组件拉走。
- 边界：只动 `platform-core` / `engine-bridge` / `portal`；mongo / nats / postgres / minio 等中间件与范围外负载一律不碰。

## ACR 镜像保留策略（25 批常态 C · 建议，不自行删）
每仓保留最近 **10 个 v 标签**（platform-core/engine-bridge/portal/base-node 各自计）；更旧标签的清理须组织方书面确认后执行（或组织方自操作），我方不自行删除任何 ACR 标签；30002 侧 retag 同策略（保留最近 10 个 24-gitee-*）。清理前必查：该 tag 是否为 dsh23 现网在用或回滚候选。

## 历史丢失修复打样（25-3 · 2026-12-02）
- 根因：轻量对话页 `/api/dsh-chat/` 新建会话后未把 sid 写回地址栏，刷新新建空会话。
- 修复：嵌套仓 `api/server/routes/dshChat.js` 增加 `history.replaceState(?sid=…)`；commit `11d6f9432`（gitee/main）。
- 正式镜像（2026-12-02 21:53 起现网）：`ACR dsh-agent/portal:v3` → `30002/myapps/portal:25-gitee-v3`（门户云构流水线 #3 首绿，19m53s）。
- 打样镜像：`192.168.66.10:30002/myapps/portal:25-hist-20261202`（基于 `24-20261202` 增量 COPY；仅作回滚备选）。
- 云构失败教训：嵌套仓 `.dockerignore` 的 `librechat*` 会排除已入库的 `librechat.yaml`，已在 `6a1516178` 加 `!librechat.yaml`；后续新增镜像所需文件须检查 `.dockerignore`。
- 回滚：`kubectl -n dsh23 set image deployment/portal portal=192.168.66.10:30002/myapps/portal:25-hist-20261202` 或 `…:24-20261202`。
- 验收实录：`logs/25-hist-refresh-verify.log`；证据 `20261202-25-hist-before-refresh-v3.png` / `-after-refresh-v3.png`。
