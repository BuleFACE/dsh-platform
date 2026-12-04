"""`dsh agent register / trace / log`（B29-I56）。

三条命令对应三个既有端点，**不新造语义**：

- `register` → 契约 §3.1-A3 `POST /v1/agents`（`agent:rw`；平台令牌）
- `trace`    → 契约 §3.3-C5 `GET /v1/sessions/:sid/trace`（I48/I49 的聚合视图：触发源 / 步骤 / 耗时 / 汇总）
- `log`      → 契约 §3.3-C5 `GET /v1/sessions/:sid/agui/events`（**原始 AG-UI 事件**，`trace` 是它的聚合版）

两者的分工写死在这里，免得后面各写一套：
**`trace` 给人看（一屏能读完这次跑得怎么样），`log` 给机器看（一条事件一行 / `--json` 原文）。**

鉴权两条路（契约 C5 明写"内部令牌优先，平台令牌并存"）：
`--internal-token` / `$DSH_INTERNAL_TOKEN` 走 `X-Internal-Token`；否则用登录后存的平台令牌
（`session:read`）。`register` 只能走平台令牌（`agent:rw`）。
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

COMMANDS = {"agent": ("run_agent", "agent：register / trace / log")}

AGENTS_PATH = "/v1/agents"
SESSIONS_PREFIX = "/v1/sessions"


def add_arguments(parser: argparse.ArgumentParser, command: str) -> None:
    if command != "agent":
        return
    parser.add_argument("action", choices=("register", "trace", "log"), help="register=建 agent；trace=聚合视图；log=原始事件")
    parser.add_argument("sid", nargs="?", help="trace / log 用的会话 ID")
    parser.add_argument("--name", help="register：agent 名（≤64 字）")
    parser.add_argument("--org", default=os.environ.get("DSH_ORG"), help="register：组织 ID（默认取登录时记住的）")
    parser.add_argument("--description", default="", help="register：描述")
    parser.add_argument("--internal-token", default=os.environ.get("DSH_INTERNAL_TOKEN"), help="内部令牌（C5 优先）")
    parser.add_argument("--limit", type=int, default=None, help="trace：最多几步；log：最多几条事件")
    parser.add_argument("--after", type=int, default=None, help="log：从哪个 canonical 序号之后开始")
    parser.add_argument("--json", action="store_true", help="把原始响应打出来（不排版）")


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
        cookie_jar_path=credentials.cookie_path(),
        ca_bundle=args.ca_bundle,
        verify_tls=not getattr(args, "insecure", False),
        timeout=float(getattr(args, "timeout", 30.0)),
    )


def _internal_headers(args: argparse.Namespace) -> dict[str, str] | None:
    token = (getattr(args, "internal_token", None) or "").strip()
    return None if token == "" else {"x-internal-token": token}


def _get(args: argparse.Namespace, path: str, params: Mapping[str, str] | None = None) -> tuple[Any, int]:
    """带两条鉴权路的一次 GET。返回 (payload, exit_code)，exit_code=0 表示成功。"""
    base_url = _base_url(args)
    if base_url == "":
        print("缺少平台地址：先 `dsh login`，或给 --base-url / $DSH_BASE_URL。", file=sys.stderr)
        return None, EXIT_USAGE
    headers = _internal_headers(args)
    saved = credentials.load()
    use_platform = headers is None and saved is not None
    if headers is None and not use_platform:
        print("没有可用凭据：给 --internal-token / $DSH_INTERNAL_TOKEN，或先 `dsh login`。", file=sys.stderr)
        return None, EXIT_USAGE

    client = _client(args, base_url)
    try:
        response = client.request(
            "GET",
            path,
            auth="platform" if use_platform else "none",
            headers=headers or {},
            params=params,
        )
        return response.json(), EXIT_OK
    except DshHttpError as exc:
        print(_explain(exc), file=sys.stderr)
        return None, (EXIT_REMOTE_MISSING if exc.status == 404 else EXIT_AUTH if exc.status in (401, 403) else EXIT_USAGE)
    except (DshNetworkError, DshConfigError) as exc:
        print(f"连不上平台（{base_url}）：{exc}", file=sys.stderr)
        return None, EXIT_AUTH
    finally:
        client.close()


def _explain(exc: DshHttpError) -> str:
    if exc.status == 404:
        return f"远端没有这个对象（{exc.code}）：检查 sid，或 C7 是否启用。"
    if exc.status in (401, 403):
        return f"鉴权没通过（{exc.code}）：{exc.message}"
    return f"远端拒绝：{exc}"


def _fmt_ms(value: Any) -> str:
    return f"{int(value)}ms" if isinstance(value, (int, float)) else "-"


# ───────────────────────── register ─────────────────────────


def _register(args: argparse.Namespace) -> int:
    name = (getattr(args, "name", None) or "").strip()
    if name == "":
        return _fail("缺少 --name：`dsh agent register --name 晨会管家 --org org-a`。", EXIT_USAGE)

    base_url = _base_url(args)
    if base_url == "":
        return _fail("缺少平台地址：先 `dsh login`，或给 --base-url / $DSH_BASE_URL。", EXIT_USAGE)
    saved = credentials.load()
    if saved is None:
        return _fail(f"未登录（{credentials.credentials_path()}）：建 agent 要平台令牌（agent:rw）。", EXIT_AUTH)

    org_id = (getattr(args, "org", None) or saved.org_id or "").strip()
    if org_id == "":
        return _fail("缺少 --org（本地凭据里也没有组织）：`--org org-a`。", EXIT_USAGE)

    body = {"name": name, "orgId": org_id, "description": getattr(args, "description", "") or ""}
    client = _client(args, base_url)
    try:
        response = client.request("POST", AGENTS_PATH, json_body=body)
        payload = response.json() or {}
    except DshHttpError as exc:
        return _fail(_explain(exc), EXIT_AUTH if exc.status in (401, 403) else EXIT_USAGE)
    except (DshNetworkError, DshConfigError) as exc:
        return _fail(f"连不上平台（{base_url}）：{exc}", EXIT_AUTH)
    finally:
        client.close()

    if getattr(args, "json", False):
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return EXIT_OK
    print(f"已建 agent：{payload.get('agentId')}")
    print(f"名称：{payload.get('name')}  组织：{payload.get('orgId')}  状态：{payload.get('status')}")
    print(f"创建时间：{payload.get('createdAt')}")
    return EXIT_OK


# ───────────────────────── trace ─────────────────────────


_KIND_ZH = {
    "status": "状态",
    "thinking": "思考",
    "message": "回复",
    "tool": "工具",
    "subagent": "子代理",
    "other": "其它",
}


def _render_trace(view: Mapping[str, Any]) -> None:
    trigger = view.get("trigger") if isinstance(view.get("trigger"), Mapping) else None
    totals = view.get("totals") if isinstance(view.get("totals"), Mapping) else {}
    print(f"会话：{view.get('sessionId')}  组织：{view.get('orgId')}")
    origin = f"触发源：{trigger.get('source')}" if trigger else "触发源：未知（未挂 enricher）"
    if trigger and trigger.get("eventId"):
        origin += f"  事件：{trigger.get('eventId')}"
    if trigger and trigger.get("wakeId"):
        origin += f"  唤醒：{trigger.get('wakeId')}"
    print(origin)
    print(
        f"运行状态：{view.get('runStatus')}  "
        f"步数：{totals.get('steps', '-')}  工具调用：{totals.get('toolCalls', '-')}  跨度：{_fmt_ms(totals.get('spanMs'))}"
    )
    if view.get("degraded"):
        print(f"（降级：{view['degraded']}）", file=sys.stderr)

    steps = view.get("steps") or []
    print("")
    print(f"{'#':>3}  {'类别':6}{'标题':44}{'耗时':>8}")
    for step in steps:
        if not isinstance(step, Mapping):
            continue
        kind = _KIND_ZH.get(str(step.get("kind")), str(step.get("kind")))
        title = str(step.get("title") or "")
        if len(title) > 42:
            title = title[:41] + "…"
        print(f"{step.get('index'):>3}  {kind:6}{title:44}{_fmt_ms(step.get('durationMs')):>8}")
    if view.get("truncated"):
        print(f"\n（已截断：共 {totals.get('steps', '?')} 步，只显示前 {len(steps)} 步）")


def _trace(args: argparse.Namespace) -> int:
    sid = (getattr(args, "sid", None) or "").strip()
    if sid == "":
        return _fail("缺少会话 ID：`dsh agent trace <sid>`。", EXIT_USAGE)
    params = {} if getattr(args, "limit", None) is None else {"limit": str(args.limit)}
    payload, code = _get(args, f"{SESSIONS_PREFIX}/{sid}/trace", params)
    if code != EXIT_OK:
        return code
    if getattr(args, "json", False):
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return EXIT_OK
    if not isinstance(payload, Mapping):
        return _fail("trace 响应不是对象（契约 §3.3-C5）", EXIT_USAGE)
    _render_trace(payload)
    return EXIT_OK


# ───────────────────────── log ─────────────────────────


def _log(args: argparse.Namespace) -> int:
    sid = (getattr(args, "sid", None) or "").strip()
    if sid == "":
        return _fail("缺少会话 ID：`dsh agent log <sid>`。", EXIT_USAGE)
    params: dict[str, str] = {}
    if getattr(args, "limit", None) is not None:
        params["limit"] = str(args.limit)
    if getattr(args, "after", None) is not None:
        params["afterSequence"] = str(args.after)
    payload, code = _get(args, f"{SESSIONS_PREFIX}/{sid}/agui/events", params or None)
    if code != EXIT_OK:
        return code
    if getattr(args, "json", False):
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return EXIT_OK
    if not isinstance(payload, Mapping):
        return _fail("events 响应不是对象（契约 §3.3-C5）", EXIT_USAGE)

    events = payload.get("events") or []
    for index, event in enumerate(events):
        if not isinstance(event, Mapping):
            continue
        name = str(event.get("type") or "?")
        detail = event.get("delta") or event.get("toolName") or event.get("messageId") or event.get("stepName") or ""
        if isinstance(detail, str) and len(detail) > 60:
            detail = detail[:59] + "…"
        print(f"{index:>4}  {name:32}{detail}")
    print(
        f"\n共 {len(events)} 条；cursor={payload.get('cursor')} canonicalSequence={payload.get('canonicalSequence')} "
        f"nextAfterSequence={payload.get('nextAfterSequence')} hasMore={payload.get('hasMore')}"
    )
    return EXIT_OK


def run_agent(args: argparse.Namespace) -> int:
    action = getattr(args, "action", None)
    if action == "register":
        return _register(args)
    if action == "trace":
        return _trace(args)
    if action == "log":
        return _log(args)
    print("用法：dsh agent register --name <名字> [--org] | dsh agent trace <sid> | dsh agent log <sid>", file=sys.stderr)
    return EXIT_USAGE
