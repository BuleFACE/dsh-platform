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
