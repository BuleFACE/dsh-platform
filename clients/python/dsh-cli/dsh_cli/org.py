"""`dsh event emit` / `dsh ticker fire` / `dsh task ls`（B29-I57）。

三个命令、三个既有端点，**不新造语义**：

- `event emit`  → 契约 §3.2-B4 `POST /v1/events`（body 是 `OrgEvent` **原文 snake_case**，不加壳）
- `ticker fire` → 契约 §3.2-B5 `POST /v1/ticker/fire`（手动触发与 15s 扫描同一条逻辑，幂等键 `tick:<scheduleId>:<fireAt>`）
- `task ls`     → 契约 §3.2-B3 `GET /v1/tasks?status=&assigneeId=&dueBefore=`（§1.5 分页）

鉴权：三条都只要**平台令牌**（`event:write` / `ticker:fire` / `task:rw`），没有内部令牌那条路——
内部令牌只对 C1/C2/C5 有意义（见 `agents.py` / `sessions.py`）。

`event emit` 的 `event_id` 自己生成 ULID（26 位 Crockford Base32，48bit 时间 + 80bit 随机）：
契约要求 `event_id` 是 ULID，而 `POST /v1/events` 是**幂等**的（`idempotency_key` 缺省取 `event_id`），
所以"重发同一条"靠 `--event-id` / `--idempotency-key` 复用，不靠重跑命令。
"""

from __future__ import annotations

import argparse
import json
import os
import secrets
import sys
import time
from typing import Any, Mapping

from dsh_sdk import DshClient, DshConfigError, DshHttpError, DshNetworkError

from . import credentials

EXIT_OK = 0
EXIT_USAGE = 2
EXIT_AUTH = 4
EXIT_REMOTE_MISSING = 6

COMMANDS = {
    "event": ("run_event", "event：emit 发一条组织事件"),
    "ticker": ("run_ticker", "ticker：fire 手动触发定时"),
    "task": ("run_task", "task：ls 列任务"),
}

EVENTS_PATH = "/v1/events"
TICKER_PATH = "/v1/ticker/fire"
TASKS_PATH = "/v1/tasks"

_CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"


def add_arguments(parser: argparse.ArgumentParser, command: str) -> None:
    if command == "event":
        parser.add_argument("action", choices=("emit",), help="emit=发一条 OrgEvent")
        parser.add_argument("--type", required=True, help="事件类型，形如 business.project-risk / org.morning")
        parser.add_argument(
            "--subject",
            default="",
            help="subject_ref，形如 task:tsk_… / org:org-a（缺省用 org:<orgId>）",
        )
        parser.add_argument("--org", default=os.environ.get("DSH_ORG"), help="组织 ID（默认取登录时记住的）")
        parser.add_argument("--domain", default=None, help="域（默认取 --type 的第一段）")
        parser.add_argument("--principal", default=None, help="发起主体，形如 user:u-1234 / agent:agt_… （默认 user:<当前主体>）")
        parser.add_argument("--event-id", default=None, help="复用既有 ULID（重发同一条时用）")
        parser.add_argument("--idempotency-key", default=None, help="幂等键（缺省取 event_id）")
        parser.add_argument("--occurred-at", default=None, help="发生时间 ISO8601（缺省=现在，UTC）")
        parser.add_argument("--dry-run", action="store_true", help="只打印将要发送的 body，不发请求")
        parser.add_argument("--json", action="store_true", help="打印原始响应")
        return
    if command == "ticker":
        parser.add_argument("action", choices=("fire",), help="fire=手动触发一次")
        parser.add_argument("--org", default=os.environ.get("DSH_ORG"), help="组织 ID（默认取登录时记住的）")
        parser.add_argument("--schedule", default=None, help="只触发这一条 scheduleId（缺省=全区扫描）")
        parser.add_argument("--at", default=None, help="触发时刻 ISO8601（缺省=服务端 now）")
        parser.add_argument("--json", action="store_true", help="打印原始响应")
        return
    if command == "task":
        parser.add_argument("action", choices=("ls",), help="ls=列任务")
        parser.add_argument("--status", default=None, choices=("created", "in_progress", "done"), help="按状态过滤")
        parser.add_argument("--assignee", default=None, help="按负责人过滤（agt_… / u-…）")
        parser.add_argument("--due-before", default=None, help="只列这个时刻之前到期的（ISO8601）")
        parser.add_argument("--limit", type=int, default=None, help="每页条数（默认服务端 50，上限 200）")
        parser.add_argument("--cursor", default=None, help="翻页游标（用上一页的 nextCursor）")
        parser.add_argument("--all", action="store_true", help="顺着 nextCursor 翻完（最多 20 页）")
        parser.add_argument("--json", action="store_true", help="打印原始响应（--all 时打印合并后的 items）")


# ───────────────────────── 小件 ─────────────────────────


def _fail(message: str, code: int) -> int:
    print(message, file=sys.stderr)
    return code


def _new_ulid(now: float | None = None) -> str:
    """26 位 ULID：48bit 毫秒时间戳 + 80bit 随机（Crockford Base32，天然按时间有序）。"""
    millis = int((time.time() if now is None else now) * 1000)
    value = (millis & ((1 << 48) - 1)) << 80 | secrets.randbits(80)
    chars = []
    for shift in range(125, -1, -5):
        chars.append(_CROCKFORD[(value >> shift) & 0x1F])
    return "".join(chars)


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


def _require_login(args: argparse.Namespace) -> tuple[str, credentials.Credentials] | int:
    """三条命令都要平台令牌；返回 (base_url, 凭据) 或退出码。"""
    base_url = _base_url(args)
    if base_url == "":
        return _fail("缺少平台地址：先 `dsh login`，或给 --base-url / $DSH_BASE_URL。", EXIT_USAGE)
    saved = credentials.load()
    if saved is None:
        return _fail(f"未登录（{credentials.credentials_path()}）：这三条要平台令牌。", EXIT_AUTH)
    return base_url, saved


def _explain(exc: DshHttpError) -> str:
    if exc.status == 404:
        return f"远端没有这个对象（{exc.code}）：{exc.message}"
    if exc.status in (401, 403):
        return f"鉴权没通过（{exc.code}）：{exc.message}"
    if exc.status == 409:
        return f"状态冲突（{exc.code}）：{exc.message}"
    return f"远端拒绝（{exc.status} {exc.code}）：{exc.message}"


def _request(args: argparse.Namespace, method: str, path: str, *, json_body: Any = None,
             params: Mapping[str, str] | None = None) -> tuple[Any, int]:
    """一次平台令牌请求。返回 (payload, exit_code)，exit_code=0 表示成功。"""
    resolved = _require_login(args)
    if isinstance(resolved, int):
        return None, resolved
    base_url, _saved = resolved
    client = _client(args, base_url)
    try:
        response = client.request(method, path, json_body=json_body, params=params)
        return response.json(), EXIT_OK
    except DshHttpError as exc:
        print(_explain(exc), file=sys.stderr)
        return None, (EXIT_REMOTE_MISSING if exc.status == 404 else EXIT_AUTH if exc.status in (401, 403) else EXIT_USAGE)
    except (DshNetworkError, DshConfigError) as exc:
        print(f"连不上平台（{base_url}）：{exc}", file=sys.stderr)
        return None, EXIT_AUTH
    finally:
        client.close()


def _parse_principal(value: str) -> dict[str, str]:
    """`user:u-1234` → `{type, id}`。

    **不给就不发这个键**：`EventsController` 的口径是「主体由令牌决定，body 不得冒充」——
    缺省由服务端按令牌补齐；给了但和令牌不一致直接 403 `FORBIDDEN_POLICY`。
    所以默认不发，是唯一不会把演示搞崩的选择。
    """
    raw = (value or "").strip()
    if raw == "":
        raise ValueError("空主体")
    kind, _, ident = raw.partition(":")
    if ident.strip() == "":
        raise ValueError("主体要写成 type:id，例如 user:u-1234")
    return {"type": kind.strip(), "id": ident.strip()}


# ───────────────────────── event emit ─────────────────────────


def _emit(args: argparse.Namespace) -> int:
    resolved = _require_login(args)
    if isinstance(resolved, int):
        return resolved
    _base_url_value, saved = resolved

    type_ = (getattr(args, "type", None) or "").strip()
    if "." not in type_:
        return _fail("--type 要带域前缀，形如 business.project-risk / org.morning。", EXIT_USAGE)

    org_id = (getattr(args, "org", None) or saved.org_id or "").strip()
    if org_id == "":
        return _fail("缺少 --org（本地凭据里也没有组织）：`--org org-a`。", EXIT_USAGE)

    subject = (getattr(args, "subject", None) or "").strip() or f"org:{org_id}"
    event_id = (getattr(args, "event_id", None) or "").strip() or _new_ulid()
    body: dict[str, Any] = {
        "event_id": event_id,
        "type": type_,
        "org_id": org_id,
        "domain": (getattr(args, "domain", None) or type_.split(".", 1)[0]).strip(),
        "subject_ref": subject,
        "idempotency_key": (getattr(args, "idempotency_key", None) or "").strip() or event_id,
    }
    # occurred_at 不给就由服务端补（避免本机时钟偏移写进事件）；principal 同理（见 _parse_principal）。
    occurred_at = (getattr(args, "occurred_at", None) or "").strip()
    if occurred_at:
        body["occurred_at"] = occurred_at
    principal = (getattr(args, "principal", None) or "").strip()
    if principal:
        try:
            body["principal"] = _parse_principal(principal)
        except ValueError as exc:
            return _fail(f"--principal 不对：{exc}", EXIT_USAGE)

    if getattr(args, "dry_run", False):
        print(json.dumps(body, ensure_ascii=False, indent=2))
        print("\n（--dry-run：未发请求）", file=sys.stderr)
        return EXIT_OK

    payload, code = _request(args, "POST", EVENTS_PATH, json_body=body)
    if code != EXIT_OK:
        return code
    if getattr(args, "json", False):
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return EXIT_OK
    payload = payload if isinstance(payload, Mapping) else {}
    duplicate = bool(payload.get("duplicate"))
    print(f"{'幂等命中（已存在）' if duplicate else '已发事件'}：{payload.get('eventId')}  seq={payload.get('seq')}")
    print(f"类型：{body['type']}  组织：{body['org_id']}  对象：{body['subject_ref']}")
    if "principal" in body:
        print(f"主体：{body['principal']['type']}:{body['principal']['id']}（必须与令牌一致，否则 403）")
    return EXIT_OK


# ───────────────────────── ticker fire ─────────────────────────


def _fire(args: argparse.Namespace) -> int:
    resolved = _require_login(args)
    if isinstance(resolved, int):
        return resolved
    _base_url_value, saved = resolved

    org_id = (getattr(args, "org", None) or saved.org_id or "").strip()
    if org_id == "":
        return _fail("缺少 --org（本地凭据里也没有组织）：`--org org-a`。", EXIT_USAGE)

    schedule = (getattr(args, "schedule", None) or "").strip()
    at = (getattr(args, "at", None) or "").strip()
    body = {"orgId": org_id, "scheduleId": schedule or None, "at": at or None}

    payload, code = _request(args, "POST", TICKER_PATH, json_body=body)
    if code != EXIT_OK:
        return code
    if getattr(args, "json", False):
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return EXIT_OK
    payload = payload if isinstance(payload, Mapping) else {}
    events = payload.get("events") or []
    print(f"触发完成：{payload.get('fired', len(events))} 条（组织 {org_id}"
          f"{'，日程 ' + schedule if schedule else '，全组织扫描'}）")
    for index, event in enumerate(events):
        if not isinstance(event, Mapping):
            continue
        print(f"  {index}> {event.get('eventId')}  schedule={event.get('scheduleId')}  fireAt={event.get('fireAt')}")
    if not events:
        print("（没有到期日程：手动触发与 15s 扫描同一条逻辑，无到期自然就是 0 条）")
    return EXIT_OK


# ───────────────────────── task ls ─────────────────────────

_STATUS_ZH = {"created": "待开始", "in_progress": "进行中", "done": "已完成"}


def _task_ls(args: argparse.Namespace) -> int:
    params: dict[str, str] = {}
    if getattr(args, "status", None):
        params["status"] = args.status
    if getattr(args, "assignee", None):
        params["assigneeId"] = args.assignee
    if getattr(args, "due_before", None):
        params["dueBefore"] = args.due_before
    if getattr(args, "limit", None) is not None:
        params["limit"] = str(args.limit)
    cursor = (getattr(args, "cursor", None) or "").strip()
    if cursor:
        params["cursor"] = cursor

    if not getattr(args, "all", False):
        payload, code = _request(args, "GET", TASKS_PATH, params=params or None)
        if code != EXIT_OK:
            return code
        return _print_tasks(args, payload)

    # --all：顺着 nextCursor 翻页（最多 20 页，防后端游标坏了死循环）
    items: list[Any] = []
    pages = 0
    while pages < 20:
        payload, code = _request(args, "GET", TASKS_PATH, params=params or None)
        if code != EXIT_OK:
            return code
        payload = payload if isinstance(payload, Mapping) else {}
        items.extend(payload.get("items") or [])
        pages += 1
        nxt = payload.get("nextCursor")
        if not payload.get("hasMore") or not isinstance(nxt, str) or nxt == "":
            break
        params["cursor"] = nxt
    return _print_tasks(args, {"items": items, "nextCursor": None, "hasMore": False, "pages": pages})


def _print_tasks(args: argparse.Namespace, payload: Any) -> int:
    if getattr(args, "json", False):
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return EXIT_OK
    if not isinstance(payload, Mapping):
        return _fail("tasks 响应不是对象（契约 §1.5 分页）", EXIT_USAGE)
    items = [item for item in (payload.get("items") or []) if isinstance(item, Mapping)]
    if not items:
        print("没有匹配的任务。")
        return EXIT_OK
    print(f"{'ID':26}{'状态':8}{'标题':30}{'负责人':18}{'截止'}")
    for task in items:
        task_id = str(task.get("taskId") or "")
        status = _STATUS_ZH.get(str(task.get("status")), str(task.get("status")))
        title = str(task.get("title") or "")
        if len(title) > 28:
            title = title[:27] + "…"
        assignee = str(task.get("assigneeId") or "-")
        due = str(task.get("dueAt") or "-")
        print(f"{task_id:26}{status:8}{title:30}{assignee:18}{due}")
    print(f"\n共 {len(items)} 条；hasMore={payload.get('hasMore')} nextCursor={payload.get('nextCursor')}")
    if payload.get("pages"):
        print(f"（翻了 {payload['pages']} 页）")
    return EXIT_OK


# ───────────────────────── 入口 ─────────────────────────


def run_event(args: argparse.Namespace) -> int:
    if getattr(args, "action", None) == "emit":
        return _emit(args)
    print("用法：dsh event emit --type org.morning [--subject …] [--org …]", file=sys.stderr)
    return EXIT_USAGE


def run_ticker(args: argparse.Namespace) -> int:
    if getattr(args, "action", None) == "fire":
        return _fire(args)
    print("用法：dsh ticker fire [--org …] [--schedule sch_…] [--at …]", file=sys.stderr)
    return EXIT_USAGE


def run_task(args: argparse.Namespace) -> int:
    if getattr(args, "action", None) == "ls":
        return _task_ls(args)
    print("用法：dsh task ls [--status …] [--assignee …] [--all]", file=sys.stderr)
    return EXIT_USAGE
