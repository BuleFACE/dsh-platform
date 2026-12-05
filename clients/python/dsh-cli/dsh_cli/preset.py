"""`dsh preset push/ls` + `dsh org config set/show`（B29-I58）。

派单把这两组命令放在同一个白名单文件（`dsh_cli/preset.py`）里，所以这个模块自注册
**两个命令组**：`preset`（§3.2-B2 预设三件套）与 `org`（§3.2-B1 组织配置）。

三条端点，一条比一条容易写歪，先把口径钉住：

- `preset push` → `POST /v1/presets`（`{name, orgId, manifest}`，名 ≤64 字，`manifest` 必须是对象）；
  `--publish` 接着打 `POST /v1/presets/:id/publish`（无 body，可选 `Idempotency-Key`）。
  **`digest` 只打印服务端给的，绝不在本地算**（契约明写：客户端不得自己算）。
- `preset ls` → `GET /v1/presets?orgId=&status=` + §1.5 分页。
- `org config set` → `PUT /v1/orgs/:orgId/config`，**全量替换**，`If-Match` 是硬要求：
  缺头 428、版本不符 409 + `details.current`；org 还没有配置行时，只有 `If-Match: *` 才允许创建（201）。
  所以本命令的缺省行为是「**先 GET 拿 `updatedAt` 当 `If-Match`**」，GET 拿不到（403 `ORG_MISMATCH`，
  即"还没这行"）才退成 `*`。**这不是贴心，是唯一不会踩 409/428 的写法**（真机已验）。

退出码在 0/2/4/6 之外多用了一个 **7 = 前置条件/状态冲突**（409 `CONFLICT` / 409 `PRESET_STATE_CONFLICT` / 428）。
理由：这两种失败的正确处置是"重读再写"，和"参数写错(2)"、"没权限(4)"、"对象不存在(6)"都不一样，
脚本里要能分支。README 的退出码表因此需要补一行 7（本文件不在 I58 白名单内，见回执 §三.1）。
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from typing import Any, Mapping

from dsh_sdk import DshClient, DshConfigError, DshHttpError, DshNetworkError

from . import credentials

EXIT_OK = 0
EXIT_USAGE = 2
EXIT_AUTH = 4
EXIT_REMOTE_MISSING = 6
EXIT_CONFLICT = 7

COMMANDS = {
    "preset": ("run_preset", "preset：push / ls 预设"),
    "org": ("run_org", "org：config set / show 组织配置"),
}

PRESETS_PATH = "/v1/presets"


def add_arguments(parser: argparse.ArgumentParser, command: str) -> None:
    if command == "preset":
        parser.add_argument("action", choices=("push", "ls"), help="push=建预设（可顺势发布）；ls=列预设")
        parser.add_argument("--name", help="push：预设名（≤64 字）")
        parser.add_argument("--org", default=os.environ.get("DSH_ORG"), help="组织 ID（默认取登录时记住的）")
        parser.add_argument("--manifest", help="push：manifest JSON 文件路径（-表示从 stdin 读）")
        parser.add_argument("--publish", action="store_true", help="push：建完立刻发布")
        parser.add_argument("--idempotency-key", default=None, help="publish：幂等键（重试同一个键不会重复发布）")
        parser.add_argument("--status", default=None, choices=("draft", "published"), help="ls：按状态过滤")
        parser.add_argument("--limit", type=int, default=None, help="ls：每页条数（默认 50，上限 200）")
        parser.add_argument("--cursor", default=None, help="ls：翻页游标（用上一页的 nextCursor）")
        parser.add_argument("--all", action="store_true", help="ls：顺着 nextCursor 翻完（最多 20 页）")
        parser.add_argument("--dry-run", action="store_true", help="push：只打印将要发送的 body")
        parser.add_argument("--json", action="store_true", help="打印原始响应")
        return
    if command == "org":
        parser.add_argument("action", choices=("config",), help="config=组织配置（set / show）")
        parser.add_argument("what", choices=("set", "show"), help="set=全量替换（PUT）；show=读当前配置（GET）")
        parser.add_argument("--org", default=os.environ.get("DSH_ORG"), help="组织 ID（默认取登录时记住的）")
        parser.add_argument("--file", default=None, help="set：整个 body 的 JSON 文件（给了就用它，忽略下面的分项参数）")
        parser.add_argument("--name", default=None, help="set：组织名（分项写法，必填）")
        parser.add_argument("--responsibilities", default=None, help="set：职责描述")
        parser.add_argument("--subscription", action="append", default=None, help="set：订阅的事件类型，可重复")
        parser.add_argument("--schedule", action="append", default=None, help="set：scheduleId，可重复")
        parser.add_argument("--member", action="append", default=None, help="set：成员 uid:role（role 只有 owner/member），可重复")
        parser.add_argument(
            "--if-match",
            dest="if_match",
            default=None,
            help="set：显式版本（缺省自动 GET 取 updatedAt；新建传 *）",
        )
        parser.add_argument("--dry-run", action="store_true", help="set：只打印 body 与 If-Match 策略，不发 PUT")
        parser.add_argument("--json", action="store_true", help="打印原始响应")
        return


# ───────────────────────── 小件 ─────────────────────────


def _fail(message: str, code: int) -> int:
    print(message, file=sys.stderr)
    return code


def _base_url(args: argparse.Namespace) -> str:
    saved = credentials.load()
    return (args.base_url or (saved.base_url if saved else "") or "").strip()


def _client(args: argparse.Namespace, base_url: str) -> DshClient:
    saved = credentials.load()
    return DshClient(
        base_url,
        portal_token=saved.portal_token if saved else None,
        access_token=saved.access_token if saved else None,
        access_token_expires_at=saved.expires_at if saved else None,
        access_token_org_id=saved.org_id if saved else None,
        cookie_jar_path=credentials.cookie_path(),
        ca_bundle=args.ca_bundle,
        verify_tls=not getattr(args, "insecure", False),
        timeout=float(getattr(args, "timeout", 30.0)),
    )


def _session(args: argparse.Namespace) -> tuple[str, credentials.Credentials] | int:
    """返回 (base_url, 凭据) 或退出码——本模块所有命令都要平台令牌。"""
    base_url = _base_url(args)
    if base_url == "":
        return _fail("缺少平台地址：先 `dsh login`，或给 --base-url / $DSH_BASE_URL。", EXIT_USAGE)
    saved = credentials.load()
    if saved is None:
        return _fail(f"未登录（{credentials.credentials_path()}）：这些命令要平台令牌。", EXIT_AUTH)
    return base_url, saved


def _error_details(exc: DshHttpError) -> Mapping[str, Any]:
    """从错误信封 `{"error": {…, "details": {…}}}` 里捞 details（捞不到给空表，绝不猜）。"""
    body = getattr(exc, "body", None)
    if isinstance(body, Mapping):
        envelope = body.get("error")
        if isinstance(envelope, Mapping):
            details = envelope.get("details")
            if isinstance(details, Mapping):
                return details
    return {}


def _explain(exc: DshHttpError) -> str:
    if exc.status == 428:
        return "缺 If-Match（428 PRECONDITION_REQUIRED）：PUT 是全量替换，必须带版本。"
    if exc.status == 409:
        details = _error_details(exc)
        current = details.get("current", "<未知>")
        if exc.code == "PRESET_STATE_CONFLICT":
            return f"预设状态冲突（{exc.code}）：{exc.message}"
        return f"版本冲突（{exc.code}）：{exc.message}（当前版本 {current}）"
    if exc.status == 404:
        return f"远端没有这个对象（{exc.code}）：{exc.message}"
    if exc.status in (401, 403):
        return f"鉴权没通过（{exc.code}）：{exc.message}"
    return f"远端拒绝（{exc.status} {exc.code}）：{exc.message}"


def _code_for(exc: DshHttpError) -> int:
    if exc.status in (409, 428):
        return EXIT_CONFLICT
    if exc.status == 404:
        return EXIT_REMOTE_MISSING
    if exc.status in (401, 403):
        return EXIT_AUTH
    return EXIT_USAGE


def _call(
    args: argparse.Namespace,
    method: str,
    path: str,
    *,
    json_body: Any = None,
    params: Mapping[str, str] | None = None,
    headers: Mapping[str, str] | None = None,
    quiet_auth: bool = False,
) -> tuple[Any, int, Mapping[str, str]]:
    """一次平台令牌请求，连响应头一起带回来（`ETag` 有用）。

    `quiet_auth=True` 时不打印 401/403 的原文——只给「探测当前版本」这类
    "403 也是正常结果"的调用方用（例如 GET 组织配置没行时回 403 ORG_MISMATCH）。
    """
    resolved = _session(args)
    if isinstance(resolved, int):
        return None, resolved, {}
    base_url, _saved = resolved
    client = _client(args, base_url)
    try:
        response = client.request(method, path, json_body=json_body, params=params, headers=headers or {})
        return response.json(), EXIT_OK, response.headers
    except DshHttpError as exc:
        if not (quiet_auth and exc.status in (401, 403)):
            print(_explain(exc), file=sys.stderr)
        return None, _code_for(exc), {}
    except (DshNetworkError, DshConfigError) as exc:
        print(f"连不上平台（{base_url}）：{exc}", file=sys.stderr)
        return None, EXIT_AUTH, {}
    finally:
        client.close()


def _read_json_file(path: str) -> Any:
    """`-` 读 stdin；其余当文件路径。解析失败抛 ValueError（调用方转成退 2）。"""
    if path == "-":
        raw = sys.stdin.read()
    else:
        try:
            with open(path, encoding="utf-8") as handle:
                raw = handle.read()
        except OSError as exc:
            raise ValueError(f"读不到 {path}（{exc}）") from exc
    try:
        return json.loads(raw)
    except ValueError as exc:
        raise ValueError(f"{path if path != '-' else 'stdin'} 不是合法 JSON（{exc}）") from exc


def _org_id(args: argparse.Namespace, saved: credentials.Credentials) -> str:
    return (getattr(args, "org", None) or saved.org_id or "").strip()


# ───────────────────────── preset ─────────────────────────


def _preset_push(args: argparse.Namespace) -> int:
    resolved = _session(args)
    if isinstance(resolved, int):
        return resolved
    _base_url_value, saved = resolved

    name = (getattr(args, "name", None) or "").strip()
    if name == "":
        return _fail("缺少 --name：`dsh preset push --name 晨会管家 --manifest p.json`。", EXIT_USAGE)
    if len(name) > 64:
        return _fail("--name 最多 64 字（服务端也这样判，先挡在本地）。", EXIT_USAGE)
    org_id = _org_id(args, saved)
    if org_id == "":
        return _fail("缺少 --org（本地凭据里也没有组织）：`--org org-a`。", EXIT_USAGE)

    manifest_path = (getattr(args, "manifest", None) or "").strip()
    if manifest_path == "":
        return _fail("缺少 --manifest：给一个 manifest JSON 文件（或 `-` 从 stdin 读）。", EXIT_USAGE)
    try:
        manifest = _read_json_file(manifest_path)
    except ValueError as exc:
        return _fail(str(exc), EXIT_USAGE)
    if not isinstance(manifest, dict):
        return _fail("manifest 必须是 JSON 对象（契约 §3.2-B2）。", EXIT_USAGE)

    body = {"name": name, "orgId": org_id, "manifest": manifest}

    if getattr(args, "dry_run", False):
        print(json.dumps(body, ensure_ascii=False, indent=2))
        print("\n（--dry-run：未发请求）", file=sys.stderr)
        return EXIT_OK

    payload, code, _headers = _call(args, "POST", PRESETS_PATH, json_body=body)
    if code != EXIT_OK:
        return code
    payload = payload if isinstance(payload, Mapping) else {}
    if getattr(args, "json", False) and not getattr(args, "publish", False):
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return EXIT_OK
    print(f"已建预设：{payload.get('presetId')}")
    print(
        f"名称：{payload.get('name')}  组织：{org_id}  版本：{payload.get('version')}  "
        f"状态：{payload.get('status')}"
    )
    print(f"digest：{payload.get('digest')}（服务端算的，客户端不自己算）")

    if not getattr(args, "publish", False):
        return EXIT_OK
    return _preset_publish(args, str(payload.get("presetId") or ""))


def _preset_publish(args: argparse.Namespace, preset_id: str) -> int:
    if preset_id == "":
        return _fail("新建响应里没有 presetId，无法发布。", EXIT_USAGE)
    headers: dict[str, str] = {}
    key = (getattr(args, "idempotency_key", None) or "").strip()
    if key:
        headers["idempotency-key"] = key
    payload, code, _h = _call(args, "POST", f"{PRESETS_PATH}/{preset_id}/publish", headers=headers or None)
    if code != EXIT_OK:
        if code == EXIT_CONFLICT:
            print("（提示：同一 draft 重复 publish 会 409 PRESET_STATE_CONFLICT——它已经是 published 了）", file=sys.stderr)
        return code
    if getattr(args, "json", False):
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return EXIT_OK
    payload = payload if isinstance(payload, Mapping) else {}
    print(f"已发布：{payload.get('presetId')}  版本：{payload.get('version')}  状态：{payload.get('status')}")
    print(f"发布时间：{payload.get('publishedAt')}  digest：{payload.get('digest')}")
    return EXIT_OK


_STATUS_ZH = {"draft": "草稿", "published": "已发布"}


def _preset_ls(args: argparse.Namespace) -> int:
    resolved = _session(args)
    if isinstance(resolved, int):
        return resolved
    _base_url_value, saved = resolved
    org_id = _org_id(args, saved)

    params: dict[str, str] = {}
    if org_id:
        params["orgId"] = org_id
    if getattr(args, "status", None):
        params["status"] = args.status
    if getattr(args, "limit", None) is not None:
        params["limit"] = str(args.limit)
    cursor = (getattr(args, "cursor", None) or "").strip()
    if cursor:
        params["cursor"] = cursor

    if not getattr(args, "all", False):
        payload, code, _h = _call(args, "GET", PRESETS_PATH, params=params or None)
        if code != EXIT_OK:
            return code
        return _print_presets(args, payload)

    items: list[Any] = []
    pages = 0
    while pages < 20:
        payload, code, _h = _call(args, "GET", PRESETS_PATH, params=params or None)
        if code != EXIT_OK:
            return code
        payload = payload if isinstance(payload, Mapping) else {}
        items.extend(payload.get("items") or [])
        pages += 1
        nxt = payload.get("nextCursor")
        if not payload.get("hasMore") or not isinstance(nxt, str) or nxt == "":
            break
        params["cursor"] = nxt
    return _print_presets(args, {"items": items, "nextCursor": None, "hasMore": False, "pages": pages})


def _print_presets(args: argparse.Namespace, payload: Any) -> int:
    if getattr(args, "json", False):
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return EXIT_OK
    if not isinstance(payload, Mapping):
        return _fail("presets 响应不是对象（契约 §1.5 分页）", EXIT_USAGE)
    items = [item for item in (payload.get("items") or []) if isinstance(item, Mapping)]
    if not items:
        print("没有匹配的预设。")
        return EXIT_OK
    print(f"{'预设 ID':20}{'名称':22}{'版本':6}{'状态':8}{'digest':18}{'创建时间'}")
    for preset in items:
        preset_id = str(preset.get("presetId") or "")
        name = str(preset.get("name") or "")
        if len(name) > 20:
            name = name[:19] + "…"
        status = _STATUS_ZH.get(str(preset.get("status")), str(preset.get("status")))
        digest = str(preset.get("digest") or "")
        digest_short = digest[7:19] if digest.startswith("sha256:") else digest[:12]
        print(
            f"{preset_id:20}{name:22}{str(preset.get('version')):6}{status:8}{digest_short:18}"
            f"{preset.get('createdAt')}"
        )
    print(f"\n共 {len(items)} 条；hasMore={payload.get('hasMore')} nextCursor={payload.get('nextCursor')}")
    if payload.get("pages"):
        print(f"（翻了 {payload['pages']} 页）")
    return EXIT_OK


# ───────────────────────── org config ─────────────────────────


def _build_org_body(args: argparse.Namespace) -> dict[str, Any] | int:
    file_path = (getattr(args, "file", None) or "").strip()
    if file_path:
        try:
            body = _read_json_file(file_path)
        except ValueError as exc:
            return _fail(str(exc), EXIT_USAGE)
        if not isinstance(body, dict):
            return _fail("--file 必须是 JSON 对象（PUT 的 body）。", EXIT_USAGE)
        if not isinstance(body.get("name"), str) or str(body.get("name")).strip() == "":
            return _fail("--file 里必须有非空 name（契约 §3.2-B1）。", EXIT_USAGE)
        return body

    name = (getattr(args, "name", None) or "").strip()
    if name == "":
        return _fail("缺少 --name（或给 --file 一次给全量 body）。", EXIT_USAGE)

    members: list[dict[str, str]] = []
    for item in getattr(args, "member", None) or []:
        uid, _, role = str(item).partition(":")
        if uid.strip() == "" or role.strip() not in ("owner", "member"):
            return _fail(f"--member 要写成 uid:role（role 只有 owner/member），收到 `{item}`。", EXIT_USAGE)
        members.append({"uid": uid.strip(), "role": role.strip()})

    return {
        "name": name,
        "responsibilities": getattr(args, "responsibilities", None) or "",
        "members": members,
        "subscriptions": list(getattr(args, "subscription", None) or []),
        "schedules": list(getattr(args, "schedule", None) or []),
    }


def _org_config_show(args: argparse.Namespace) -> int:
    resolved = _session(args)
    if isinstance(resolved, int):
        return resolved
    _base_url_value, saved = resolved
    org_id = _org_id(args, saved)
    if org_id == "":
        return _fail("缺少 --org（本地凭据里也没有组织）：`--org org-a`。", EXIT_USAGE)
    payload, code, _h = _call(args, "GET", f"/v1/orgs/{org_id}/config")
    if code != EXIT_OK:
        return code
    if getattr(args, "json", False):
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return EXIT_OK
    _print_org_config(payload)
    return EXIT_OK


def _print_org_config(payload: Any) -> None:
    if not isinstance(payload, Mapping):
        print("（响应不是对象）", file=sys.stderr)
        return
    parent = payload.get("parentOrgId")
    print(f"组织：{payload.get('orgId')}  名称：{payload.get('name')}  上级：{parent if parent else '-'}")
    responsibilities = payload.get("responsibilities") or ""
    print(f"职责：{responsibilities if responsibilities else '-'}")
    members = payload.get("members") or []
    print(f"成员（{len(members)}）：")
    for member in members:
        if isinstance(member, Mapping):
            print(f"  - {member.get('uid')}  {member.get('role')}")
    subscriptions = payload.get("subscriptions") or []
    print(f"订阅：{', '.join(str(s) for s in subscriptions) if subscriptions else '-'}")
    schedules = payload.get("schedules") or []
    print(f"日程：{', '.join(str(s) for s in schedules) if schedules else '-'}")
    print(f"版本（If-Match 用这个）：{payload.get('updatedAt')}")


def _resolve_if_match(args: argparse.Namespace, org_id: str) -> tuple[str, int]:
    """拿 `If-Match`。显式给了就用；否则 GET 一次取 `updatedAt`，拿不到就是 `*`（新建）。"""
    explicit = getattr(args, "if_match", None)
    if explicit is not None and str(explicit).strip() != "":
        return str(explicit).strip(), EXIT_OK

    payload, code, _headers = _call(args, "GET", f"/v1/orgs/{org_id}/config", quiet_auth=True)
    if code == EXIT_OK and isinstance(payload, Mapping) and payload.get("updatedAt"):
        return str(payload["updatedAt"]), EXIT_OK
    if code in (EXIT_AUTH, EXIT_REMOTE_MISSING):
        # 403 ORG_MISMATCH 就是「这行还不存在」（契约 §3.2-B1 刻意不回 404）；用 * 让服务端决定建不建
        print("（该组织还没有配置行：If-Match 用 *，本次是新建）", file=sys.stderr)
        return "*", EXIT_OK
    return "", code


def _org_config_set(args: argparse.Namespace) -> int:
    resolved = _session(args)
    if isinstance(resolved, int):
        return resolved
    _base_url_value, saved = resolved
    org_id = _org_id(args, saved)
    if org_id == "":
        return _fail("缺少 --org（本地凭据里也没有组织）：`--org org-a`。", EXIT_USAGE)

    body = _build_org_body(args)
    if isinstance(body, int):
        return body

    if getattr(args, "dry_run", False):
        print(json.dumps(body, ensure_ascii=False, indent=2))
        explicit = getattr(args, "if_match", None)
        shown = str(explicit).strip() if explicit else "<自动：先 GET 取 updatedAt，没有则 *>"
        print(f"\nIf-Match: {shown}\n（--dry-run：未发 PUT）", file=sys.stderr)
        return EXIT_OK

    if_match, code = _resolve_if_match(args, org_id)
    if code != EXIT_OK:
        return code

    payload, code, headers = _call(
        args,
        "PUT",
        f"/v1/orgs/{org_id}/config",
        json_body=body,
        headers={"if-match": if_match},
    )
    if code != EXIT_OK:
        if code == EXIT_CONFLICT:
            print(
                "（提示：PUT 是全量替换，版本变了就必须重读——先 `dsh org config show` 再重跑，"
                "或显式 `--if-match <current>`）",
                file=sys.stderr,
            )
        return code
    if getattr(args, "json", False):
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return EXIT_OK
    _print_org_config(payload)
    etag = headers.get("etag") or headers.get("ETag")
    if isinstance(etag, str) and etag:
        print(f"ETag：{etag}")
    return EXIT_OK


# ───────────────────────── 入口 ─────────────────────────


def run_preset(args: argparse.Namespace) -> int:
    action = getattr(args, "action", None)
    if action == "push":
        return _preset_push(args)
    if action == "ls":
        return _preset_ls(args)
    print("用法：dsh preset push --name <名字> --manifest <file> [--publish] | dsh preset ls", file=sys.stderr)
    return EXIT_USAGE


def run_org(args: argparse.Namespace) -> int:
    what = getattr(args, "what", None)
    if what == "set":
        return _org_config_set(args)
    if what == "show":
        return _org_config_show(args)
    print("用法：dsh org config set --name <名字> … | dsh org config show", file=sys.stderr)
    return EXIT_USAGE
