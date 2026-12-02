# -*- coding: utf-8 -*-
"""收口：基线显式开启 LFS。apply 清单 → 重建 gitea-0 → batch 200 → 新对象真实 push 复验。"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _ssh import connect, run, print_result

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "..", "_evidence", "w2", "raw", "phase6-baseline-on.txt")
if os.path.exists(RAW):
    os.remove(RAW)

REMOTE_SH = r'''#!/bin/bash
set -u
BASE=http://192.168.66.10:30083
TOKEN=f55803ea1fc9bbf5fbfb5e40912a85756709648d

echo "=== 1. apply ==="
kubectl apply -f /home/raticat/gitea-deploy/gitea-k3s.yaml

echo "=== 2. restart gitea pod ==="
kubectl delete pod gitea-0 -n gitea
for i in $(seq 1 36); do
  rd=$(kubectl get pod -n gitea -l app=gitea -o jsonpath='{.items[0].status.containerStatuses[0].ready}' 2>/dev/null)
  echo "tick=$i ready=$rd"
  [ "$rd" = "true" ] && break
  sleep 5
done

echo "=== 3. sts env ==="
kubectl get sts gitea -n gitea -o jsonpath='{range .spec.template.spec.containers[0].env[*]}{.name}={.value}{"\n"}{end}'
echo "--- container env ---"
kubectl exec -n gitea gitea-0 -- env | grep -i lfs

echo "=== 4. batch upload both repos (expect 200) ==="
for repo in lfs-demo lfs-demo2; do
  oid=1f89bec29e40aa1cc28e0d59b355e5575d73bfe246edf38aad5fc9f7e801ca18
  code=$(curl -s -o /tmp/batch-$repo.json -w '%{http_code}' -u "admin:${TOKEN}" -X POST "${BASE}/admin/${repo}.git/info/lfs/objects/batch" \
    -H 'Content-Type: application/vnd.git-lfs+json' -H 'Accept: application/vnd.git-lfs+json' \
    -d "{\"operation\":\"upload\",\"transfers\":[\"basic\"],\"objects\":[{\"oid\":\"${oid}\",\"size\":2048}]}")
  echo "repo=${repo} HTTP=${code}"
  head -c 400 /tmp/batch-$repo.json; echo
done

echo "=== 5. lfs_size before new push ==="
kubectl exec -n gitea gitea-postgres-0 -- psql -U gitea -d gitea -c "select name,lfs_size from repository order by name;"

echo "=== 6. new lfs object push ==="
head -c 4096 /dev/urandom > /tmp/lfs-sample2.bin
sha256sum /tmp/lfs-sample2.bin
cd ~/lfs-demo
cp /tmp/lfs-sample2.bin sample2.bin
git add sample2.bin
git commit -m "chore: second lfs object after baseline enable"
git push origin main 2>&1
echo "--- git lfs ls-files ---"
git lfs ls-files

echo "=== 7. lfs_size after new push ==="
kubectl exec -n gitea gitea-postgres-0 -- psql -U gitea -d gitea -c "select name,lfs_size from repository order by name;"

echo "=== 8. remote objects on disk ==="
kubectl exec -n gitea gitea-0 -- sh -c 'find /data/git/lfs -type f -exec ls -la {} \;'

echo "=== 9. app.ini lfs lines ==="
kubectl exec -n gitea gitea-0 -- sh -c 'grep -n -E "LFS_START_SERVER|LFS_JWT_SECRET|\[lfs\]|ENABLED" /data/gitea/conf/app.ini'

echo "=== 10. startup/request logs ==="
kubectl logs -n gitea gitea-0 --tail=150 | grep -iE 'lfs server|lfs storage|batch|upload|verify' | tail -n 20
'''

cli = connect()
try:
    sftp = cli.open_sftp()
    sftp.put(os.path.join(HERE, "gitea-k3s.yaml"), "/home/raticat/gitea-deploy/gitea-k3s.yaml")
    with sftp.open("/home/raticat/gitea-deploy/phase6_verify.sh", "w") as f:
        f.write(REMOTE_SH)
    sftp.close()
    r = run(cli, "bash /home/raticat/gitea-deploy/phase6_verify.sh", timeout=300)
    print_result("phase6_baseline_on", r, RAW)
    print("exit_code=", r["exit_code"])
finally:
    cli.close()
print("DONE ->", os.path.normpath(RAW))
