"""`dsh agent register / create / ls / show / trace / log`。

B29-I56 的三条命令先落地：`register` / `trace` / `log`，对应三个既有端点，**不新造语义**：

- `register` → 契约 §3.1-A3 `POST /v1/agents`（`agent:rw`；平台令牌）
- `trace`    → 契约 §3.3-C5 `GET /v1/sessions/:sid/trace`（I48/I49 的聚合视图：触发源 / 步骤 / 耗时 / 汇总）
- `log`      → 契约 §3.3-C5 `GET /v1/sessions/:sid/agui/events`（**原始 AG-UI 事件**，`trace` 是它的聚合版）

两者的分工写死在这里，免得后面各写一套：
**`trace` 给人看（一屏能读完这次跑得怎么样），`log` 给机器看（一条事件一行 / `--json` 原文）。**

B30-I07 增量补三条服务账号命令（原 J10 `agent init` 并入本条）：

- `create` → `POST /v1/agents` 建服务账号；`--from <模板名>` 先按内置模板在平台侧生成
  预设草稿（`POST /v1/presets`，draft），再把 `presetId` 绑到账号上；`--preset` 则直接绑定
  既有预设。**服务账号 secret 只在创建响应里出现一次**，`ls` / `show` 永不回显。
- `ls`    → `GET /v1/agents?orgId=&status=`（§1.5 分页）。
- `show`  → `GET /v1/agents/:agentId`；账号带 `presetId` 时再取 `GET /v1/presets/:presetId`，
  把 manifest 连同 `plugins[]` 一起回显。

鉴权两条路（契约 C5 明写"内部令牌优先，平台令牌并存"）：
`--internal-token` / `$DSH_INTERNAL_TOKEN` 走 `X-Internal-Token`；否则用登录后存的平台令牌
（`session:read`）。`register` / `create` / `ls` / `show` 主路走平台令牌（`agent:rw`）；
本地没有可用平台凭据时，内部令牌作为兜底路由（B30-I23），过期凭据不再本地抛 `DshAuthError`。
"""

from __future__ import annotations

import argparse
import copy
import json
import os
import sys
from typing import Any, Mapping

from dsh_sdk import DshAuthError, DshClient, DshConfigError, DshHttpError, DshNetworkError

from . import credentials
from . import _route

EXIT_OK = 0
EXIT_USAGE = 2
EXIT_AUTH = 4
EXIT_REMOTE_MISSING = 6
EXIT_CONFLICT = 7

COMMANDS = {"agent": ("run_agent", "agent：register / create / ls / show / trace / log")}

AGENTS_PATH = "/v1/agents"
PRESETS_PATH = "/v1/presets"
SESSIONS_PREFIX = "/v1/sessions"

AGENT_STATUSES = ("active", "suspended", "retired")

# 服务账号凭据可能落在创建响应的哪几个键上；show/ls 一律剔除，永不回显。
_SECRET_KEYS = ("secret", "servicetoken", "serviceaccounttoken", "apikey", "token")

# ───────────────────────── 内置模板（原 agent init） ─────────────────────────
#
# 模板只产出**预设草稿 manifest**：人设 / 模型 / `plugins[]`。至少一个模板带非空
# `plugins[]`（I06 契约：元素 `{name, package, config}`；config 的值只允许 `${VAR}`
# 变量引用，不许明文密钥）。模板在客户端本地生成，不打网络；草稿发布仍走 `preset push`。

BUILTIN_TEMPLATES: dict[str, dict[str, Any]] = {
    "workspace": {
        "label": "通用工作台管家（不带插件）",
        "manifest": {
            "systemPrompt": "你是组织内的工作台助手：准确回答内部问题，需要工具时再调用已授权的插件。",
            "model": "default",
            "plugins": [],
        },
    },
    "tool-assisted": {
        "label": "带插件的管家（示例：组织记忆插件）",
        "manifest": {
            "systemPrompt": "你是组织记忆管家：先检索已有记忆，再结合当前问题作答；记忆写入走授权插件。",
            "model": "default",
            "plugins": [
                {
                    "name": "org-memory",
                    "package": "@dsh/plugin-memory",
                    "config": {"store": "${MEMORY_STORE}", "agentId": "${DSH_AGENT_ID}"},
                }
            ],
        },
    },
}


def template_names() -> list[str]:
    return sorted(BUILTIN_TEMPLATES)


def template_manifest(name: str) -> dict[str, Any] | None:
    """按模板名深拷贝一份 manifest；未知模板返回 `None`（调用方转成退 2）。"""
    entry = BUILTIN_TEMPLATES.get(name)
    if entry is None:
        return None
    return copy.deepcopy(entry["manifest"])


def add_arguments(parser: argparse.ArgumentParser, command: str) -> None:
    if command != "agent":
        return
    parser.add_argument(
        "action",
        choices=("register", "create", "ls", "show", "trace", "log"),
        help="register=旧版注册；create=建服务账号（可带模板草稿）；ls=列表；show=详情；trace=聚合视图；log=原始事件",
    )
    parser.add_argument("sid", nargs="?", help="trace / log 用的会话 ID；show 用的 agent ID")
    parser.add_argument("--name", help="register / create：agent 名（≤64 字）")
    parser.add_argument("--org", default=os.environ.get("DSH_ORG"), help="组织 ID（默认取登录时记住的）")
    parser.add_argument("--description", default="", help="register / create：描述")
    parser.add_argument("--responsible", default=None, help="create：负责人 ID（缺省取令牌主体；契约外字段，先透传）")
    parser.add_argument("--preset", default=None, help="create：绑定既有预设 ID；与 --from 二选一")
    parser.add_argument(
        "--from",
        dest="from_template",
        metavar="模板名",
        help=f"create：从内置模板生成预设草稿（内置：{', '.join(template_names())}）",
    )
    parser.add_argument("--status", choices=AGENT_STATUSES, help="ls：按状态过滤")
    parser.add_argument("--limit", type=int, default=None, help="ls：每页条数；trace：最多几步；log：最多几条事件")
    parser.add_argument("--cursor", default=None, help="ls：翻页游标（用上一页的 nextCursor）")
    parser.add_argument("--all", action="store_true", help="ls：顺着 nextCursor 翻完（最多 20 页）")
    parser.add_argument("--internal-token", default=os.environ.get("DSH_INTERNAL_TOKEN"), help="内部令牌（C5 优先）")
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
        access_token=saved.access_token if saved else None,
        access_token_expires_at=saved.expires_at if saved else None,
        access_token_org_id=saved.org_id if saved else None,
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


# ───────────────────────── 平台令牌 / 内部令牌请求（create / ls / show） ─────────────────────────


def _platform_session(args: argparse.Namespace) -> dict[str, Any] | int:
    """选路：未过期平台凭据 → 平台路；否则内部令牌兜底；都没有 → 退出码。"""
    resolved = _route.resolve(args)
    if isinstance(resolved, tuple):
        return _fail(resolved[1], resolved[0])
    return resolved


def _platform_request(
    args: argparse.Namespace,
    method: str,
    path: str,
    *,
    json_body: Any = None,
    params: Mapping[str, str] | None = None,
) -> tuple[Any, int]:
    """一次平台 / 内部请求。返回 (payload, exit_code)，exit_code=0 表示成功。"""
    resolved = _platform_session(args)
    if isinstance(resolved, int):
        return None, resolved
    client = _route.client_of(args, resolved["base_url"])
    try:
        response = client.request(
            method,
            path,
            json_body=json_body,
            params=params,
            auth="platform" if resolved["kind"] == "platform" else "none",
            headers=resolved["headers"],
        )
        return response.json(), EXIT_OK
    except DshAuthError as exc:
        print(f"鉴权没通过：{exc}", file=sys.stderr)
        return None, EXIT_AUTH
    except DshHttpError as exc:
        print(_explain(exc), file=sys.stderr)
        if exc.status in (409, 428):
            code = EXIT_CONFLICT
        elif exc.status == 404:
            code = EXIT_REMOTE_MISSING
        elif exc.status in (401, 403):
            code = EXIT_AUTH
        else:
            code = EXIT_USAGE
        return None, code
    except (DshNetworkError, DshConfigError) as exc:
        print(f"连不上平台（{resolved['base_url']}）：{exc}", file=sys.stderr)
        return None, EXIT_AUTH
    finally:
        client.close()


def _secret_items(payload: Mapping[str, Any]) -> list[tuple[str, str]]:
    items: list[tuple[str, str]] = []
    for key, value in payload.items():
        if key.lower() in _SECRET_KEYS and isinstance(value, str) and value != "":
            items.append((key, value))
    return items


def _redacted(payload: Mapping[str, Any]) -> dict[str, Any]:
    """show 的 `--json` 视图：凭据键一律剔除，详情接口即便带回也不外显。"""
    return {key: value for key, value in payload.items() if key.lower() not in _SECRET_KEYS}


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
    except DshAuthError as exc:
        return _fail(f"鉴权没通过：{exc}", EXIT_AUTH)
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


# ───────────────────────── create（B30-I07） ─────────────────────────


def _create(args: argparse.Namespace) -> int:
    resolved = _platform_session(args)
    if isinstance(resolved, int):
        return resolved
    saved = resolved["saved"]

    name = (getattr(args, "name", None) or "").strip()
    if name == "":
        return _fail("缺少 --name：`dsh agent create --name 晨会管家 --org org-a`。", EXIT_USAGE)
    if len(name) > 64:
        return _fail("--name 最多 64 字（服务端也这样判，先挡在本地）。", EXIT_USAGE)
    org_id = (getattr(args, "org", None) or (saved.org_id if saved else None) or "").strip()
    if org_id == "":
        return _fail("缺少 --org（本地凭据里也没有组织）：`--org org-a`。", EXIT_USAGE)

    from_template = (getattr(args, "from_template", None) or "").strip()
    preset_flag = (getattr(args, "preset", None) or "").strip()
    if from_template and preset_flag:
        return _fail("--from 与 --preset 二选一：前者从模板生成草稿，后者绑定既有预设。", EXIT_USAGE)

    preset_id: str | None = preset_flag or None

    # --from：先按内置模板在平台侧落一份 draft 预设，再把 presetId 绑到账号上。
    if from_template:
        manifest = template_manifest(from_template)
        if manifest is None:
            return _fail(
                f"未知模板 `{from_template}`；内置模板：{', '.join(template_names())}。",
                EXIT_USAGE,
            )
        preset_body = {"name": f"{name} 预设", "orgId": org_id, "manifest": manifest}
        draft, code = _platform_request(args, "POST", PRESETS_PATH, json_body=preset_body)
        if code != EXIT_OK:
            return code
        draft = draft if isinstance(draft, Mapping) else {}
        preset_id = str(draft.get("presetId") or "")
        if preset_id == "":
            return _fail("预设草稿创建响应里没有 presetId，无法绑定。", EXIT_USAGE)

    body: dict[str, Any] = {"name": name, "orgId": org_id}
    responsible = (getattr(args, "responsible", None) or "").strip()
    if responsible:
        body["responsibleId"] = responsible
    if preset_id:
        body["presetId"] = preset_id
    description = getattr(args, "description", "") or ""
    if description:
        body["description"] = description

    payload, code = _platform_request(args, "POST", AGENTS_PATH, json_body=body)
    if code != EXIT_OK:
        return code
    payload = payload if isinstance(payload, Mapping) else {}

    if getattr(args, "json", False):
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return EXIT_OK

    print(f"已建服务账号：{payload.get('agentId')}")
    print(f"名称：{payload.get('name')}  组织：{payload.get('orgId')}  状态：{payload.get('status')}")
    if preset_id:
        print(f"绑定预设：{preset_id}")
    print(f"创建时间：{payload.get('createdAt')}")
    _print_secret_once(payload)
    return EXIT_OK


def _print_secret_once(payload: Mapping[str, Any]) -> None:
    """服务账号 secret 只在创建这一刻展示；ls / show 路径根本不调这里。"""
    items = _secret_items(payload)
    if not items:
        return
    print("")
    print("⚠ 服务账号凭据（仅此一次展示，请立即妥善保存；后续 ls / show 都不再返回）：")
    for key, value in items:
        print(f"  {key}={value}")


# ───────────────────────── ls（B30-I07） ─────────────────────────


def _ls(args: argparse.Namespace) -> int:
    resolved = _platform_session(args)
    if isinstance(resolved, int):
        return resolved
    saved = resolved["saved"]
    org_id = (getattr(args, "org", None) or (saved.org_id if saved else None) or "").strip()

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
        payload, code = _platform_request(args, "GET", AGENTS_PATH, params=params or None)
        if code != EXIT_OK:
            return code
        return _print_agents(args, payload)

    items: list[Any] = []
    pages = 0
    while pages < 20:
        payload, code = _platform_request(args, "GET", AGENTS_PATH, params=params or None)
        if code != EXIT_OK:
            return code
        payload = payload if isinstance(payload, Mapping) else {}
        items.extend(payload.get("items") or [])
        pages += 1
        nxt = payload.get("nextCursor")
        if not payload.get("hasMore") or not isinstance(nxt, str) or nxt == "":
            break
        params["cursor"] = nxt
    return _print_agents(args, {"items": items, "nextCursor": None, "hasMore": False, "pages": pages})


def _print_agents(args: argparse.Namespace, payload: Any) -> int:
    if getattr(args, "json", False):
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return EXIT_OK
    if not isinstance(payload, Mapping):
        return _fail("agents 响应不是对象（契约 §1.5 分页）", EXIT_USAGE)
    items = [item for item in (payload.get("items") or []) if isinstance(item, Mapping)]
    if not items:
        print("没有匹配的 agent。")
        return EXIT_OK
    print(f"{'Agent ID':20}{'名称':22}{'组织':14}{'负责人':18}{'状态':8}{'创建时间'}")
    for agent in items:
        agent_id = str(agent.get("agentId") or "")
        name = str(agent.get("name") or "")
        if len(name) > 20:
            name = name[:19] + "…"
        responsible = str(agent.get("responsibleId") or "-")
        print(
            f"{agent_id:20}{name:22}{str(agent.get('orgId') or '-'):14}{responsible:18}"
            f"{str(agent.get('status') or '-'):8}{agent.get('createdAt') or '-'}"
        )
    print(f"\n共 {len(items)} 条；hasMore={payload.get('hasMore')} nextCursor={payload.get('nextCursor')}")
    if payload.get("pages"):
        print(f"（翻了 {payload['pages']} 页）")
    return EXIT_OK


# ───────────────────────── show（B30-I07） ─────────────────────────


def _show(args: argparse.Namespace) -> int:
    agent_id = (getattr(args, "sid", None) or "").strip()
    if agent_id == "":
        return _fail("缺少 agent ID：`dsh agent show <agentId>`。", EXIT_USAGE)

    payload, code = _platform_request(args, "GET", f"{AGENTS_PATH}/{agent_id}")
    if code != EXIT_OK:
        return code
    agent = payload if isinstance(payload, Mapping) else {}

    if getattr(args, "json", False):
        print(json.dumps(_redacted(agent), ensure_ascii=False, indent=2))
        return EXIT_OK

    print(f"Agent：{agent.get('agentId')}")
    print(f"名称：{agent.get('name')}  组织：{agent.get('orgId')}  状态：{agent.get('status')}")
    responsible = agent.get("responsibleId")
    if responsible:
        print(f"负责人：{responsible}")
    preset_id = str(agent.get("presetId") or "")
    if preset_id:
        print(f"绑定预设：{preset_id}")
        preset, preset_code = _platform_request(args, "GET", f"{PRESETS_PATH}/{preset_id}")
        if preset_code != EXIT_OK:
            return preset_code
        _print_preset_manifest(preset if isinstance(preset, Mapping) else {})
    print(f"创建时间：{agent.get('createdAt')}")
    return EXIT_OK


def _print_preset_manifest(preset: Mapping[str, Any]) -> None:
    manifest = preset.get("manifest")
    if not isinstance(manifest, Mapping):
        print("（预设没有 manifest 原文）")
        return
    system_prompt = str(manifest.get("systemPrompt") or "")
    if system_prompt:
        print(f"模型：{manifest.get('model') or '-'}")
        print(f"人设：{system_prompt}")
    plugins = manifest.get("plugins") or []
    print(f"插件（{len(plugins)}）：")
    if not plugins:
        print("  -（无）")
        return
    for plugin in plugins:
        if not isinstance(plugin, Mapping):
            continue
        name = str(plugin.get("name") or "?")
        package = str(plugin.get("package") or "-")
        print(f"  - {name}（{package}）")
        config = plugin.get("config")
        if isinstance(config, Mapping) and config:
            for key, value in config.items():
                print(f"      {key}={value}")


def run_agent(args: argparse.Namespace) -> int:
    action = getattr(args, "action", None)
    if action == "register":
        return _register(args)
    if action == "create":
        return _create(args)
    if action == "ls":
        return _ls(args)
    if action == "show":
        return _show(args)
    if action == "trace":
        return _trace(args)
    if action == "log":
        return _log(args)
    print(
        "用法：dsh agent create --name <名字> --org <组织> [--responsible <id>] [--preset <id> | --from <模板>]\n"
        "      dsh agent ls [--org] [--status] [--all]\n"
        "      dsh agent show <agentId>\n"
        "      dsh agent register --name <名字> [--org] | dsh agent trace <sid> | dsh agent log <sid>",
        file=sys.stderr,
    )
    return EXIT_USAGE
