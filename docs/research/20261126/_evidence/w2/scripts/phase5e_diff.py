# -*- coding: utf-8 -*-
"""live 与交付 yaml 关键字段比对：镜像、端口、副本、资源、卷、探针、env 值。"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _ssh import connect, run, print_result

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "..", "_evidence", "w2", "raw", "phase5e-live-diff.txt")
if os.path.exists(RAW):
    os.remove(RAW)

cli = connect()
try:
    r = run(cli, "kubectl get sts gitea gitea-postgres -n gitea -o jsonpath='{range .items[*]}{.metadata.name}{\"\\t\"}{.spec.replicas}{\"\\t\"}{.spec.template.spec.containers[0].image}{\"\\t\"}{.spec.template.spec.containers[0].resources}{\"\\n\"}{end}'", timeout=60)
    print_result("sts_images_resources", r, RAW)

    r = run(cli, "kubectl get svc gitea gitea-postgres -n gitea -o jsonpath='{range .items[*]}{.metadata.name}{\"\\t\"}{.spec.type}{\"\\t\"}{.spec.ports}{\"\\n\"}{end}'", timeout=60)
    print_result("svc", r, RAW)

    r = run(cli, "kubectl get sts gitea -n gitea -o json | python3 -c \"import json,sys;d=json.load(sys.stdin);c=d['spec']['template']['spec']['containers'][0];print('probe=',c.get('readinessProbe'),c.get('livenessProbe'));print('mounts=',[m['name'] for m in c['volumeMounts']]);print('vols=',[v['name'] for v in d['spec']['template']['spec']['volumes']]);print('vct=',[v['name'] for v in d['spec']['volumeClaimTemplates']]);print('env=',[(e['name'],e.get('value') or e.get('valueFrom',{}).get('secretKeyRef',{}).get('key')) for e in c['env']])\"", timeout=60)
    print_result("gitea_spec", r, RAW)

    r = run(cli, "kubectl get sts gitea-postgres -n gitea -o json | python3 -c \"import json,sys;d=json.load(sys.stdin);c=d['spec']['template']['spec']['containers'][0];print('mounts=',[m['name'] for m in c['volumeMounts']]);print('vct=',[v['name'] for v in d['spec']['volumeClaimTemplates']]);print('env=',[(e['name'],e.get('value') or e.get('valueFrom',{}).get('secretKeyRef',{}).get('key')) for e in c['env']])\"", timeout=60)
    print_result("pg_spec", r, RAW)

    # 镜像在 containerd 中的实际引用与架构
    r = run(cli, "k3s ctr images ls 2>/dev/null | grep -E 'gitea|postgres' ", timeout=60)
    print_result("images_in_ctr", r, RAW)

    r = run(cli, "curl -s -o /dev/null -w 'login=%{http_code}\\n' http://192.168.66.10:30083/user/login; curl -s http://192.168.66.10:30083/api/healthz | head -5", timeout=60)
    print_result("health_after_apply", r, RAW)
finally:
    cli.close()
print("DONE ->", os.path.normpath(RAW))
