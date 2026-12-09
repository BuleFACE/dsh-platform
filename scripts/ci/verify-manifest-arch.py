#!/usr/bin/env python3
"""校验镜像索引（manifest list / OCI index）的双臂，并逐个核对子镜像 config 的架构。

为什么不用 `docker image inspect`：
  runner 上的 docker 28 起默认启用 containerd image store，对多架构 tag 执行
  `docker image inspect` 拿到的是 **index 描述符**，Os / Architecture 字段为空，
  断言会误判失败（B33-W0-B 首次构建实测踩到）。故直接走 Distribution API：

    GET /v2/<repo>/manifests/<tag>            → 索引；断言 platform 集合
    GET /v2/<repo>/manifests/<child digest>   → 子清单；取 config.digest
    GET /v2/<repo>/blobs/<config digest>      → config；断言 os / architecture

用法：
  verify-manifest-arch.py --registry REG --repository NS/REPO --ref TAG \\
      [--expect linux/amd64 --expect linux/arm64] [--require-arch arm64|amd64] [--print]

凭据：ACR_USERNAME / ACR_PASSWORD（环境变量，可缺省=匿名拉取，如 docker.io 公共镜像）。
退出码：0 全通过；1 断言失败；2 参数/连通性问题。
"""
import argparse
import base64
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request

ACCEPT_INDEX = ",".join([
    "application/vnd.oci.image.index.v1+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
])
ACCEPT_MANIFEST = ",".join([
    "application/vnd.oci.image.manifest.v1+json",
    "application/vnd.docker.distribution.manifest.v2+json",
])


class Api:
    def __init__(self, registry, repository, user=None, password=None, verbose=False):
        self.registry = registry
        self.repository = repository
        self.user = user
        self.password = password
        self.verbose = verbose
        self.token = None
        self.basic = None
        if user and password:
            self.basic = base64.b64encode(f"{user}:{password}".encode()).decode()

    def _open(self, url, accept, auth):
        req = urllib.request.Request(url)
        if accept:
            req.add_header("Accept", accept)
        if auth:
            req.add_header("Authorization", auth)
        return urllib.request.urlopen(req, timeout=90)

    def _challenge(self):
        """访问 /v2/ 拿 Bearer 质询，再换 token；registry 不要求鉴权则返回 None。"""
        url = f"https://{self.registry}/v2/"
        auth = f"Basic {self.basic}" if self.basic else None
        try:
            self._open(url, None, auth).read()
            if self.verbose:
                print("registry /v2/ 无需鉴权")
            return None
        except urllib.error.HTTPError as exc:
            if exc.code != 401:
                raise
            header = exc.headers.get("WWW-Authenticate", "")
        params = dict(re.findall(r'(\w+)="([^"]*)"', header))
        if not header.lower().startswith("bearer") or "realm" not in params:
            raise SystemExit(f"不支持的鉴权质询：{header!r}")
        if self.verbose:
            print(f"Bearer 质询：realm={params['realm']} service={params.get('service')}")
        query = {"scope": f"repository:{self.repository}:pull"}
        if params.get("service"):
            query["service"] = params["service"]
        sep = "&" if "?" in params["realm"] else "?"
        token_url = f"{params['realm']}{sep}{urllib.parse.urlencode(query)}"
        body = json.loads(self._open(token_url, None, auth).read() or b"{}")
        return body.get("token") or body.get("access_token")

    def auth_header(self):
        if self.token:
            return f"Bearer {self.token}"
        return f"Basic {self.basic}" if self.basic else None

    def get(self, path, accept):
        url = f"https://{self.registry}/v2/{self.repository}/{path}"
        if self.token is None:
            self.token = self._challenge()
        try:
            return self._open(url, accept, self.auth_header()).read()
        except urllib.error.HTTPError as exc:
            raise SystemExit(f"GET {url} 失败：HTTP {exc.code} {exc.read()[:400]!r}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--registry", required=True)
    ap.add_argument("--repository", required=True, help="含命名空间，如 dsh-agent/dsh-runtime-test")
    ap.add_argument("--ref", required=True, help="tag 或 sha256:… 摘要")
    ap.add_argument("--expect", action="append", default=[], help="期望平台，如 linux/amd64；可多次")
    ap.add_argument("--require-arch", action="append", default=[], help="必须核对 config 的架构；可多次")
    ap.add_argument("--subset", action="store_true", help="只要求期望平台是子集（镜像本来就多平台时用；默认要求完全相等）")
    ap.add_argument("--print", dest="print_body", action="store_true", help="打印索引/子清单/config 原文")
    ap.add_argument("--verbose", action="store_true")
    args = ap.parse_args()

    expect = args.expect or ["linux/amd64", "linux/arm64"]
    require = args.require_arch or [p.split("/")[1] for p in expect]

    api = Api(args.registry, args.repository,
              os.environ.get("ACR_USERNAME") or None,
              os.environ.get("ACR_PASSWORD") or None,
              args.verbose)

    raw_index = api.get(f"manifests/{args.ref}", ACCEPT_INDEX)
    index = json.loads(raw_index)
    if args.print_body:
        print("---- index ----")
        print(raw_index.decode("utf-8", "replace"))
    if "manifests" not in index:
        raise SystemExit(f"ref={args.ref} 不是索引（mediaType={index.get('mediaType')}），单臂镜像不满足双臂判据")

    got = {}
    for m in index["manifests"]:
        p = m.get("platform") or {}
        got[f"{p.get('os')}/{p.get('architecture')}"] = m["digest"]
    print(f"index mediaType: {index.get('mediaType')}")
    print(f"index platforms: {sorted(got)}   digest: {[m['digest'] for m in index['manifests']]}")
    if args.subset:
        missing = sorted(set(expect) - set(got))
        if missing:
            raise SystemExit(f"缺少期望平台：{missing}（实际 {sorted(got)}）")
    elif sorted(got) != sorted(expect):
        raise SystemExit(f"平台集合不符：期望 {sorted(expect)}，实际 {sorted(got)}")

    for arch in require:
        key = f"linux/{arch}"
        digest = got.get(key)
        if not digest:
            raise SystemExit(f"索引中没有 {key}")
        raw_manifest = api.get(f"manifests/{digest}", ACCEPT_MANIFEST)
        manifest = json.loads(raw_manifest)
        if args.print_body:
            print(f"---- {key} manifest {digest} ----")
            print(raw_manifest.decode("utf-8", "replace"))
        cfg_digest = manifest["config"]["digest"]
        raw_cfg = api.get(f"blobs/{cfg_digest}", None)
        cfg = json.loads(raw_cfg)
        if args.print_body:
            print(f"---- {key} config {cfg_digest} ----")
            print(raw_cfg.decode("utf-8", "replace"))
        print(f"{key}: manifest={digest} config={cfg_digest} "
              f"os={cfg.get('os')} architecture={cfg.get('architecture')}")
        if cfg.get("os") != "linux" or cfg.get("architecture") != arch:
            raise SystemExit(f"{key} 的 config 不符：os={cfg.get('os')} architecture={cfg.get('architecture')}")

    print("rc=0：索引双臂 + 子镜像 config 架构全部通过")


if __name__ == "__main__":
    sys.exit(main())
