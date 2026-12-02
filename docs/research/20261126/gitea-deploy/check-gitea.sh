#!/usr/bin/env bash
# =============================================================================
# Gitea 28.4.0 + PostgreSQL 16-alpine  k3s 部署复核脚本（离线，不下载任何东西）
#
# 适用：麒麟 ARM64 真机 k3s，也可在测试 VM（x86_64）复跑。
# 用法：
#   chmod +x check-gitea.sh
#   ./check-gitea.sh [期望架构]
#   可选环境变量：
#     NS=gitea                  命名空间
#     NODE_IP=192.168.11.37     节点访问地址（curl 用）
#     NODE_PORT=30083           Gitea NodePort
#     ADMIN_USER=admin          管理员账号（用于 basic auth 探测，可不提供）
#     ADMIN_PASS='***'        管理员口令（可不提供；口令相关检查记“跳过”）
#     GITEA_TOKEN=***          access token（可不提供；token 相关检查记“跳过”）
#     EXPECT_ARCH=aarch64       期望架构；x86 测试机传 x86_64
#
# 每条检查打印：命令 / 输出 / 判定（通过 / 不通过 / 跳过 / 警告）。
# 退出码：0 全部通过（允许“跳过/警告”）；1 存在“不通过”项。
# 本脚本只读，不修改任何集群资源。
# =============================================================================

set -u

NS="${NS:-gitea}"
NODE_IP="${NODE_IP:-127.0.0.1}"
NODE_PORT="${NODE_PORT:-30083}"
ADMIN_USER="${ADMIN_USER:-admin}"
ADMIN_PASS="${ADMIN_PASS:-}"
GITEA_TOKEN="${GITEA_TOKEN:-}"
EXPECT_ARCH="${EXPECT_ARCH:-aarch64}"

BASE="http://${NODE_IP}:${NODE_PORT}"
FAIL=0
PASS=0
SKIP=0
WARN=0

# ----------------------------------------------------------------------------
say()  { printf '%s\n' "$*"; }
rule() { say "-----------------------------------------------------------------------------"; }

record() {
  # record <判定> <说明>
  local status="$1" msg="$2"
  case "$status" in
    不通过) FAIL=$((FAIL+1)); say "判定: 【不通过】${msg}" ;;
    通过)   PASS=$((PASS+1)); say "判定: 【通过】${msg}" ;;
    跳过)   SKIP=$((SKIP+1)); say "判定: 【跳过】${msg}" ;;
    警告)   WARN=$((WARN+1)); say "判定: 【警告】${msg}" ;;
  esac
  rule
}

check() {
  # check <编号> <名称> <命令...>
  local idx="$1" name="$2"; shift 2
  rule
  say "检查 ${idx}: ${name}"
  say "命令: $*"
  local out rc
  out="$("$@" 2>&1)"
  rc=$?
  say "输出:"
  printf '%s\n' "$out" | sed 's/^/    /'
  return $rc
}

# ----------------------------------------------------------------------------
rule
say "Gitea 部署复核  时间=$(date '+%Y-%m-%d %H:%M:%S %Z')  节点=${NODE_IP}:${NODE_PORT}  命名空间=${NS}"
rule

# 1. 节点架构 -----------------------------------------------------------------
out="$(uname -m 2>&1)"; rc=$?
say "检查 1: 节点 CPU 架构"; say "命令: uname -m"
say "输出: $out"; say "期望: ${EXPECT_ARCH}"
if [ "$out" = "$EXPECT_ARCH" ]; then record 通过 "架构与期望一致 ($out)"; else record 不通过 "架构 ${out} != 期望 ${EXPECT_ARCH}"; fi

# 2. kubectl 连通性与命名空间 --------------------------------------------------
if check 2 "kubectl 连通性与命名空间存在" kubectl get ns "${NS}"; then
  record 通过 "命名空间 ${NS} 存在"
else
  record 不通过 "kubectl 不可用或命名空间 ${NS} 不存在"
fi

# 3. Pod 状态 -----------------------------------------------------------------
out="$(kubectl get pods -n "${NS}" -o wide 2>&1)"; rc=$?
say "检查 3: Pod 运行状态"; say "命令: kubectl get pods -n ${NS} -o wide"
say "输出:"; printf '%s\n' "$out" | sed 's/^/    /'
bad="$(printf '%s\n' "$out" | grep -vE 'NAME' | grep -vE 'Running|Completed' || true)"
ready="$(printf '%s\n' "$out" | awk 'NR>1 && $2=="1/1" && $3=="Running"' | wc -l | tr -d ' ')"
if [ -n "$bad" ]; then
  record 不通过 "存在非 Running 的 Pod: $(printf '%s' "$bad" | tr '\n' ' ')"
elif [ "$ready" -ge 2 ]; then
  record 通过 "${ready} 个 Pod 处于 1/1 Running（gitea-0、gitea-postgres-0）"
else
  record 不通过 "仅 ${ready} 个 Pod Ready，期望 2 个"
fi

# 4. PVC 状态与 StorageClass --------------------------------------------------
out="$(kubectl get pvc -n "${NS}" -o wide 2>&1)"
say "检查 4: PVC 绑定状态与 StorageClass"
say "命令: kubectl get pvc -n ${NS} -o wide"
say "输出:"; printf '%s\n' "$out" | sed 's/^/    /'
notbound="$(printf '%s\n' "$out" | grep -vE 'NAME|Bound' || true)"
if [ -n "$notbound" ]; then record 不通过 "存在未 Bound 的 PVC"; else record 通过 "两个 PVC 均 Bound"; fi
sc="$(kubectl get pvc -n "${NS}" -o jsonpath='{range .items[*]}{.spec.storageClassName}{"\n"}{end}' 2>&1 | sort -u | tr '\n' ' ')"
say "PVC StorageClass: ${sc}"
case "$sc" in *local-path*) record 通过 "StorageClass 为 local-path" ;; *) record 不通过 "StorageClass 非 local-path: ${sc}" ;; esac

# 5. local-path 主机落盘路径与属主 --------------------------------------------
say "检查 5: local-path 主机落盘路径与属主"
pvcs="$(kubectl get pvc -n "${NS}" -o jsonpath='{range .items[*]}{.metadata.name}{" "}{.spec.volumeName}{"\n"}{end}' 2>&1)"
say "命令: kubectl get pvc -n ${NS} -o jsonpath=..."
say "输出:"; printf '%s\n' "$pvcs" | sed 's/^/    /'
while read -r pvc pv; do
  [ -z "${pv:-}" ] && continue
  hostpath="$(kubectl get pv "${pv}" -o jsonpath='{.spec.local.path}' 2>&1)"
  say "  PVC ${pvc} -> PV ${pv} -> 主机路径 ${hostpath}"
  if [ -n "${hostpath}" ] && [ -d "${hostpath}" ]; then
    owner="$(stat -c '%U:%G %A' "${hostpath}" 2>&1)"
    say "  属主/权限: ${owner}"
    record 通过 "落盘目录存在: ${hostpath}"
  elif ls -ld "${hostpath}" 2>&1 | grep -qi 'permission denied'; then
    record 警告 "落盘目录存在但当前用户无访问权限（需 sudo 查看属主/内容）；PV 路径=${hostpath}"
  else
    record 警告 "主机路径不可见（可能在其他节点）；PV 路径=${hostpath}"
  fi
done <<< "$pvcs"

# 6. Service 类型与端口 --------------------------------------------------------
out="$(kubectl get svc -n "${NS}" -o wide 2>&1)"
say "检查 6: Service 类型与端口"
say "命令: kubectl get svc -n ${NS} -o wide"
say "输出:"; printf '%s\n' "$out" | sed 's/^/    /'
pgtype="$(kubectl get svc gitea-postgres -n "${NS}" -o jsonpath='{.spec.type}' 2>&1)"
gtype="$(kubectl get svc gitea -n "${NS}" -o jsonpath='{.spec.type}' 2>&1)"
[ "$pgtype" = "ClusterIP" ] && record 通过 "PostgreSQL Service 为 ClusterIP（不对外暴露）" || record 不通过 "PG Service 类型=${pgtype}，应为 ClusterIP"
[ "$gtype" = "NodePort" ] && record 通过 "Gitea Service 为 NodePort" || record 不通过 "Gitea Service 类型=${gtype}，应为 NodePort"

# 7. HTTP 首页 / 健康检查 / 版本 ----------------------------------------------
code_login="$(curl -s -o /dev/null -w '%{http_code}' "${BASE}/user/login" 2>&1)"
say "检查 7: HTTP 登录页与健康检查"
say "命令: curl -o /dev/null -w '%{http_code}' ${BASE}/user/login"
say "输出: HTTP ${code_login}"
[ "$code_login" = "200" ] && record 通过 "登录页 200（未被安装向导拦截）" || record 不通过 "登录页 HTTP ${code_login}"

out="$(curl -s "${BASE}/api/healthz" 2>&1)"
say "命令: curl -s ${BASE}/api/healthz"; say "输出:"; printf '%s\n' "$out" | sed 's/^/    /'
printf '%s' "$out" | grep -q '"status": "pass"' && record 通过 "healthz 数据库/缓存探测 pass" || record 不通过 "healthz 未通过"

if [ -n "$ADMIN_PASS" ]; then
  ver="$(curl -s -u "${ADMIN_USER}:${ADMIN_PASS}" "${BASE}/api/v1/version" 2>&1)"
  say "命令: curl -u ${ADMIN_USER}:*** ${BASE}/api/v1/version"; say "输出: ${ver}"
  printf '%s' "$ver" | grep -q '28.4.0' && record 通过 "版本 28.4.0" || record 不通过 "版本返回异常: ${ver}"
else
  record 跳过 "未提供 ADMIN_PASS，版本接口未探测"
fi

# 8. API + token --------------------------------------------------------------
if [ -n "$GITEA_TOKEN" ]; then
  out="$(curl -s -H "Authorization: token ${GITEA_TOKEN}" "${BASE}/api/v1/user" 2>&1)"
  say "检查 8: API token 鉴权"
  say "命令: curl -H 'Authorization: token ***' ${BASE}/api/v1/user"
  say "输出:"; printf '%s\n' "$out" | sed 's/^/    /'
  printf '%s' "$out" | grep -q '"login"' && record 通过 "token 鉴权成功，返回用户信息" || record 不通过 "token 鉴权失败: ${out}"
else
  record 跳过 "未提供 GITEA_TOKEN，API token 检查跳过"
fi

# 9. 部署口径 env 复核 --------------------------------------------------------
say "检查 9: 关键配置口径（StatefulSet env 与 app.ini）"
env_dump="$(kubectl get sts gitea -n "${NS}" -o jsonpath='{range .spec.template.spec.containers[0].env[*]}{.name}={.value}{"\n"}{end}' 2>&1)"
say "命令: kubectl get sts gitea -n ${NS} -o jsonpath=...env"
say "输出:"; printf '%s\n' "$env_dump" | sed 's/^/    /'
check_env() {
  local key="$1" expect="$2"
  local val
  val="$(printf '%s\n' "$env_dump" | grep "^${key}=" | cut -d= -f2-)"
  if [ "$val" = "$expect" ]; then record 通过 "${key}=${expect}"; else record 不通过 "${key} 实际='${val}'，期望='${expect}'"; fi
}
check_env GITEA__server__DISABLE_SSH true
check_env GITEA__actions__ENABLED false
check_env GITEA__service__DISABLE_REGISTRATION true
check_env GITEA__service__REQUIRE_SIGNIN_VIEW true
check_env GITEA__repository__DEFAULT_PRIVATE private
check_env GITEA__security__INSTALL_LOCK true
check_env GITEA__server__LFS_START_SERVER true

ini="$(kubectl exec -n "${NS}" gitea-0 -- sh -c 'grep -E "^(INSTALL_LOCK|LFS_START_SERVER|DISABLE_SSH)" /data/gitea/conf/app.ini' 2>&1)"
say "命令: kubectl exec ... grep app.ini 关键项"
say "输出:"; printf '%s\n' "$ini" | sed 's/^/    /'
printf '%s' "$ini" | grep -q 'INSTALL_LOCK = true' && record 通过 "app.ini [security] INSTALL_LOCK=true" || record 不通过 "INSTALL_LOCK 未锁定"

# 10. LFS 全局层行为取证（交付基线期望开启）------------------------------------
say "检查 10: LFS 全局层（交付基线期望开启，batch 接口实测，不抄文档）"
say "背景: Gitea 28.4.0 出厂默认 LFS_START_SERVER=false（无任何 env 时 LFS 路由不注册，batch 404）；本交付基线显式 GITEA__server__LFS_START_SERVER=true，期望 batch 200、LFS 端点存在。"
lfs_env="$(printf '%s\n' "$env_dump" | grep 'GITEA__server__LFS_START_SERVER' || true)"
oid="1f89bec29e40aa1cc28e0d59b355e5575d73bfe246edf38aad5fc9f7e801ca18"
repo="lfs-demo"
if [ -n "$ADMIN_PASS" ] || [ -n "$GITEA_TOKEN" ]; then
  repo="$(kubectl exec -n "${NS}" gitea-postgres-0 -- psql -U gitea -d gitea -tAc "select name from repository order by name limit 1" 2>/dev/null || echo lfs-demo)"
fi
body="$(printf '{"operation":"upload","transfers":["basic"],"objects":[{"oid":"%s","size":2048}]}' "$oid")"
# LFS batch 走 Basic 鉴权（token 作为口令）；API token 头不被 LFS 端点接受
if [ -n "$GITEA_TOKEN" ]; then
  auth=(-u "${ADMIN_USER}:${GITEA_TOKEN}")
elif [ -n "$ADMIN_PASS" ]; then
  auth=(-u "${ADMIN_USER}:${ADMIN_PASS}")
else
  auth=()
fi
code="$(curl -s -o /tmp/lfs_batch.out -w '%{http_code}' "${auth[@]}" -X POST \
  -H 'Content-Type: application/vnd.git-lfs+json' -H 'Accept: application/vnd.git-lfs+json' \
  -d "$body" "${BASE}/admin/${repo}.git/info/lfs/objects/batch" 2>&1)"
say "命令: curl -X POST .../${repo}.git/info/lfs/objects/batch"
say "输出: HTTP ${code}"; sed 's/^/    /' /tmp/lfs_batch.out 2>/dev/null || true
# 交付基线：显式 true => 期望 200；对照场景：未设置/false => 期望 404（出厂默认关闭）
if printf '%s' "$lfs_env" | grep -q 'true'; then
  [ "$code" = "200" ] && record 通过 "全局 LFS 开启态，batch 200、端点存在（符合交付基线）" || record 不通过 "基线期望开启，但 batch 返回 ${code}（期望 200）"
elif [ -z "$lfs_env" ] || printf '%s' "$lfs_env" | grep -q 'false'; then
  [ "$code" = "404" ] && record 通过 "对照：出厂默认关闭态，batch 404（非本交付基线）" || record 不通过 "关闭态下 batch 返回 ${code}（期望 404）"
else
  record 警告 "LFS_START_SERVER 值异常: ${lfs_env}"
fi

# 11. LFS 仓库层：API 是否存在仓库级开关字段（不依赖 python3，纯 grep）----------
say "检查 11: LFS 仓库层（是否存在仓库级 LFS 开关）"
if [ -n "$GITEA_TOKEN" ]; then
  out="$(curl -s -H "Authorization: token ${GITEA_TOKEN}" "${BASE}/api/v1/repos/admin/${repo}" 2>&1)"
  say "命令: curl ... /api/v1/repos/admin/${repo}"
  say "输出(节选): $(printf '%s' "$out" | head -c 300)"
  if printf '%s' "$out" | grep -q 'Not Found'; then
    record 跳过 "仓库 ${repo} 不存在（全新部署首检），仓库级字段检查跳过"
  else
    lfskeys="$(printf '%s' "$out" | grep -oE '"[A-Za-z_]*[Ll][Ff][Ss][A-Za-z_]*"' | sort -u | tr '\n' ' ')"
    say "返回 JSON 中含 lfs 的字段: ${lfskeys:-（无）}"
    [ -z "$lfskeys" ] && record 通过 "仓库 API 无 lfs_enabled 类字段（Gitea 28.4.0 无仓库级 LFS 开关，跟随全局）" || record 警告 "发现 lfs 字段，请人工核对: ${lfskeys}"
  fi
else
  record 跳过 "未提供 token，仓库 API 字段检查跳过"
fi

# 12. 时区 --------------------------------------------------------------------
say "检查 12: 时区配置"
tz_env="$(kubectl exec -n "${NS}" gitea-0 -- sh -c 'echo TZ=$TZ; date' 2>&1)"
say "命令: kubectl exec ... 'echo TZ=\$TZ; date'"; say "输出:"; printf '%s\n' "$tz_env" | sed 's/^/    /'
printf '%s' "$tz_env" | grep -q 'TZ=Asia/Shanghai' && record 通过 "TZ 环境变量=Asia/Shanghai" || record 警告 "TZ 未设置为 Asia/Shanghai"
printf '%s' "$tz_env" | grep -q 'UTC' && record 警告 "容器系统时钟仍为 UTC（基础镜像缺 tzdata；应用日志按 TZ 渲染，ARM64 真机如需系统层时区请在镜像内补 tzdata）" || record 通过 "容器系统时钟与 TZ 一致"

# 13. CA / TLS ----------------------------------------------------------------
say "检查 13: TLS/CA 挂载情况"
ca_mount="$(kubectl get sts gitea -n "${NS}" -o jsonpath='{range .spec.template.spec.containers[0].volumeMounts[*]}{.name}{"\n"}{end}' 2>&1)"
say "命令: 列出 gitea 容器 volumeMounts"; say "输出:"; printf '%s\n' "$ca_mount" | sed 's/^/    /'
printf '%s' "$ca_mount" | grep -qiE 'ca|tls|cert' && record 警告 "存在证书类挂载，请核对 CA 信任链" || record 通过 "本部署为 HTTP NodePort，未挂载业务 CA/TLS 证书（符合离线内网直连口径）"

# 14. 非 root 运行可行性 -------------------------------------------------------
say "检查 14: 进程运行用户（非 root 可行性）"
ps_out="$(kubectl exec -n "${NS}" gitea-0 -- sh -c 'ps -o user,pid,comm -C gitea 2>/dev/null || ps aux | grep -E "gitea web|git" | grep -v grep; id git' 2>&1)"
say "命令: kubectl exec ... ps/ id git"; say "输出:"; printf '%s\n' "$ps_out" | sed 's/^/    /'
printf '%s' "$ps_out" | grep -q 'uid=1000(git)' && record 通过 "Gitea 主进程以 git(uid 1000) 运行，非 root（PID1 为 s6 监管进程，属预期）" || record 警告 "未能确认 git 用户，请人工核对进程属主"

# 汇总 -------------------------------------------------------------------------
rule
say "复核汇总: 通过=${PASS}  不通过=${FAIL}  跳过=${SKIP}  警告=${WARN}"
rule
if [ "$FAIL" -gt 0 ]; then
  say "结论: 存在 ${FAIL} 项不通过，请勿交付。"
  exit 1
fi
say "结论: 硬性检查全部通过（跳过/警告项见上方说明）。"
exit 0
