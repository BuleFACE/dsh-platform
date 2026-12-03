#!/bin/bash
# run-all.sh — 顺序跑 B27-I05 四个失败注入用例；任一失败则整体非零退出。
# 用法：bash deploy/vm/tests/run-all.sh
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

failed=0
for t in "$HERE"/case-*.sh; do
  echo "=================================================="
  echo "== $(basename "$t")"
  echo "=================================================="
  if bash "$t"; then
    echo "-- $(basename "$t") OK"
  else
    echo "-- $(basename "$t") FAILED" >&2
    failed=1
  fi
done

echo "=================================================="
if [ "$failed" = 0 ]; then
  echo "ALL CASES PASS"
else
  echo "SOME CASES FAILED" >&2
fi
exit "$failed"
