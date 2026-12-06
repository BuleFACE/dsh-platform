"""`dsh session`：列出 / 切到 / 关闭会话（B29-I55）。

**先说清楚一个契约事实**：契约里**没有"列会话"的端点**（§3.3-C2 只有按 sid 的 bind 读写，
C5 只有按 sid 的观测面）。所以：

- `ls` 列的是**本地记下的会话**（`~/.dsh/sessions.json`，由 `resume` / `bind` 写入）。想看远端还在不在，
  加 `--online`：逐条打 `GET /v1/sessions/:sid/bind`，把 200 / 404 / 其它如实标出来。
- `resume` 先 `GET /v1/sessions/:sid/bind` 确认它还活着（`--offline` 跳过），再把它设成"当前会话"。
- `close` 先尽力 `DELETE /internal/sessions/:sid?reason=`（C1，204 幂等；要内部令牌），
  **再从本地删掉**——本地永远删，否则"关不掉的会话"会一直挂在 `ls` 里。

鉴权：C1/C2 都只认 `X-Internal-Token`（契约明写"不复用 facade.apiKey"），所以这些命令要
`--internal-token` / `$DSH_INTERNAL_TOKEN`；没有令牌时 `ls` 仍可用（纯本地），`resume --online`
与 `close` 会明确告诉你缺令牌（退出 2），**不静默跳过**。
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
from pathlib import Path
from typing import Any, Mapping

from dsh_sdk import DshClient, DshConfigError, DshHttpError, DshNetworkError

from . import credentials
from .credentials import dsh_home

EXIT_OK = 0
EXIT_USAGE = 2
EXIT_AUTH = 4
EXIT_REMOTE_MISSING = 6
"""远端说"没有这个东西"（404）：与"你没权限"（4）分开，脚本才分得清该重登还是该换个 sid。"""

COMMANDS = {"session": ("run_session", "会话：ls / resume / close")}

STORE_VERSION = 1


# ───────────────────────── 参数 ─────────────────────────


def add_arguments(parser: argparse.ArgumentParser, command: str) -> None:
    """一条 `session` 命令 + 位置参数 `<动作>`。

    刻意**不用嵌套子解析器**：嵌套后 `--internal-token` 只能写在动作之前（`dsh session --internal-token t ls`），
    跟人实际敲的顺序（`dsh session ls --internal-token t`）不一样，容易踩。用位置参数 + 选项，
    参数顺序就自由了；动作非法时 argparse 自己给退出 2。
    """
    if command != "session":
        return
    parser.add_argument(
        "action",
        choices=("ls", "resume", "close"),
        help="ls=列出本地会话；resume=切过去；close=关闭并从本地移除",
    )
    parser.add_argument("sid", nargs="?", help="会话 ID（resume / close 需要）")
    parser.add_argument(
        "--internal-token",
        default=os.environ.get("DSH_INTERNAL_TOKEN"),
        help="内部令牌（C1/C2 只认 X-Internal-Token；默认取 $DSH_INTERNAL_TOKEN）",
    )
    parser.add_argument("--online", action="store_true", help="ls：逐条 GET bind 探活（需要内部令牌）")
    parser.add_argument("--offline", action="store_true", help="resume：只看本地，不探远端")
    parser.add_argument("--all", action="store_true", help="close：清空本地全部会话")
    parser.add_argument("--reason", default="cli", help="close：关闭原因（写进 DELETE 的 query）")


# ───────────────────────── 本地登记表 ─────────────────────────


def store_path() -> Path:
    return dsh_home() / "sessions.json"


def _empty_store() -> dict[str, Any]:
    return {"version": STORE_VERSION, "current": None, "items": []}


def load_store() -> dict[str, Any]:
    """坏文件一律当空表（CLI 不该因为一个 JSON 坏掉就打不开）。"""
    path = store_path()
    try:
        document = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return _empty_store()
    if not isinstance(document, dict):
        return _empty_store()
    items = document.get("items")
    if not isinstance(items, list):
        items = []
    return {
        "version": STORE_VERSION,
        "current": document.get("current") if isinstance(document.get("current"), str) else None,
        "items": [item for item in items if isinstance(item, dict) and isinstance(item.get("sid"), str)],
    }


def save_store(store: Mapping[str, Any]) -> Path:
    path = store_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "version": STORE_VERSION,
        "current": store.get("current"),
        "items": list(store.get("items") or []),
    }
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    try:  # POSIX 600；Windows 上 chmod 只改只读位，真正保护靠目录权限
        os.chmod(path, 0o600)
    except OSError:  # pragma: no cover
        pass
    return path


def remember(sid: str, **fields: Any) -> dict[str, Any]:
    """登记一个会话并设成当前；已存在则就地更新（保留旧字段，新字段覆盖）。"""
    store = load_store()
    items = [item for item in store["items"] if item["sid"] != sid]
    previous = next((item for item in store["items"] if item["sid"] == sid), {})
    merged = {**previous, **{key: value for key, value in fields.items() if value is not None}}
    merged["sid"] = sid
    merged["savedAt"] = time.time()
    items.append(merged)
    items.sort(key=lambda item: str(item.get("savedAt") or 0))
    store["items"] = items
    store["current"] = sid
    save_store(store)
    return merged


def forget(sid: str) -> bool:
    store = load_store()
    before = len(store["items"])
    store["items"] = [item for item in store["items"] if item["sid"] != sid]
    if store.get("current") == sid:
        store["current"] = store["items"][-1]["sid"] if store["items"] else None
    save_store(store)
    return len(store["items"]) != before


def clear() -> int:
    store = load_store()
    count = len(store["items"])
    save_store(_empty_store())
    return count


def current_sid() -> str | None:
    return load_store().get("current")


# ───────────────────────── 远端 ─────────────────────────


def _fail(message: str, code: int) -> int:
    print(message, file=sys.stderr)
    return code


def _base_url(args: argparse.Namespace) -> str:
    saved = credentials.load()
    return (args.base_url or (saved.base_url if saved else "") or "").strip()


def _client(args: argparse.Namespace, base_url: str) -> DshClient:
    return DshClient(
        base_url,
        cookie_jar_path=credentials.cookie_path(),
        ca_bundle=args.ca_bundle,
        verify_tls=not getattr(args, "insecure", False),
        timeout=float(getattr(args, "timeout", 30.0)),
    )


def _internal_headers(args: argparse.Namespace) -> dict[str, str] | None:
    token = (getattr(args, "internal_token", None) or "").strip()
    return None if token == "" else {"x-internal-token": token}


def fetch_binding(client: DshClient, sid: str, headers: Mapping[str, str]) -> dict[str, Any]:
    response = client.request("GET", f"/v1/sessions/{sid}/bind", auth="none", headers=headers)
    payload = response.json()
    return payload if isinstance(payload, dict) else {}


def close_remote(client: DshClient, sid: str, headers: Mapping[str, str], reason: str) -> None:
    """C1 的 DELETE：204 幂等，重复关也成功。"""
    client.request(
        "DELETE",
        "/internal/sessions/" + sid,
        auth="none",
        headers=headers,
        params={"reason": reason},
    )


def _explain(exc: DshHttpError) -> int:
    if exc.status == 404:
        print(f"远端没有这个会话（{exc.code}）：换个 sid，或先 `dsh session ls`。", file=sys.stderr)
        return EXIT_REMOTE_MISSING
    if exc.status in (401, 403):
        print(f"内部令牌无效或权限不足（{exc.code}）：检查 --internal-token / $DSH_INTERNAL_TOKEN。", file=sys.stderr)
        return EXIT_AUTH
    print(f"远端拒绝：{exc}", file=sys.stderr)
    return EXIT_USAGE


# ───────────────────────── 三个动作 ─────────────────────────


def _fmt_time(value: Any) -> str:
    if not isinstance(value, str) or value == "":
        return "-"
    return value


def _ls(args: argparse.Namespace) -> int:
    store = load_store()
    items = store["items"]
    if not items:
        print("本地没有记过会话：先 `dsh session resume <sid>`（会把它记下来）。")
        return EXIT_OK

    headers = _internal_headers(args)
    online = bool(getattr(args, "online", False))
    if online and headers is None:
        return _fail("--online 需要内部令牌：给 --internal-token 或设 $DSH_INTERNAL_TOKEN。", EXIT_USAGE)

    client: DshClient | None = None
    base_url = _base_url(args)
    if online:
        if base_url == "":
            return _fail("缺少平台地址：先 `dsh login`，或给 --base-url / $DSH_BASE_URL。", EXIT_USAGE)
        client = _client(args, base_url)

    print(f"{'':2}{'会话':28}{'组织':10}{'主体':22}{'绑定时间':26}{'远端' if online else ''}")
    for item in items:
        mark = "*" if item["sid"] == store.get("current") else " "
        remote = ""
        if online and client is not None:
            try:
                binding = fetch_binding(client, item["sid"], headers or {})
                remote = "ok" if binding.get("sessionId") else "empty"
            except DshHttpError as exc:
                remote = f"{exc.status} {exc.code}"
            except (DshNetworkError, DshConfigError) as exc:
                remote = f"err {type(exc).__name__}"
        print(
            f"{mark:2}{item['sid']:28}{str(item.get('orgId') or '-'):10}"
            f"{str(item.get('principal') or '-'):22}{_fmt_time(item.get('boundAt')):26}{remote}"
        )
    if client is not None:
        client.close()
    print(f"\n共 {len(items)} 条；`*` 是当前会话（{store.get('current') or '-'}）")
    return EXIT_OK


def _resume(args: argparse.Namespace) -> int:
    sid = (getattr(args, "sid", None) or "").strip()
    if sid == "":
        return _fail("缺少会话 ID：`dsh session resume <sid>`。", EXIT_USAGE)

    fields: dict[str, Any] = {}
    if not getattr(args, "offline", False):
        headers = _internal_headers(args)
        if headers is None:
            return _fail(
                "确认会话需要内部令牌：给 --internal-token 或设 $DSH_INTERNAL_TOKEN（想跳过用 --offline）。",
                EXIT_USAGE,
            )
        base_url = _base_url(args)
        if base_url == "":
            return _fail("缺少平台地址：先 `dsh login`，或给 --base-url / $DSH_BASE_URL。", EXIT_USAGE)
        client = _client(args, base_url)
        try:
            binding = fetch_binding(client, sid, headers)
        except DshHttpError as exc:
            return _explain(exc)
        except (DshNetworkError, DshConfigError) as exc:
            return _fail(f"连不上平台（{base_url}）：{exc}", EXIT_AUTH)
        finally:
            client.close()
        fields["orgId"] = binding.get("orgId")
        fields["principal"] = binding.get("principal")
        fields["boundAt"] = binding.get("boundAt")
        print(f"会话 {sid}：principal={binding.get('principal') or '-'} "
              f"patchGeneration={binding.get('patchGeneration')} boundAt={_fmt_time(binding.get('boundAt'))}")
        plugins = binding.get("plugins")
        if isinstance(plugins, list) and plugins:
            print(f"插件：{', '.join(str(p) for p in plugins)}")
    remember(sid, **fields)
    print(f"已切到会话 {sid}（本地登记表：{store_path()}）")
    return EXIT_OK


def _close(args: argparse.Namespace) -> int:
    if getattr(args, "all", False):
        store = load_store()
        sids = [item["sid"] for item in store["items"]]
        if not sids:
            print("本地没有会话可清。")
            return EXIT_OK
        headers = _internal_headers(args)
        base_url = _base_url(args)
        closed = 0
        if headers is not None and base_url != "":
            client = _client(args, base_url)
            for sid in sids:
                try:
                    close_remote(client, sid, headers, getattr(args, "reason", "cli"))
                    closed += 1
                except DshHttpError as exc:
                    if exc.status != 404:
                        print(f"  会话 {sid}：远端关闭失败（{exc.code}）", file=sys.stderr)
                except (DshNetworkError, DshConfigError) as exc:
                    print(f"  会话 {sid}：远端不可达（{exc}）", file=sys.stderr)
            client.close()
        else:
            print("没有内部令牌或平台地址：只清本地，不关远端。", file=sys.stderr)
        count = clear()
        print(f"已清 {count} 条本地会话（远端关闭 {closed} 条）")
        return EXIT_OK

    sid = (getattr(args, "sid", None) or "").strip()
    if sid == "":
        return _fail("缺少会话 ID：`dsh session close <sid>`，或用 `--all` 清空。", EXIT_USAGE)

    headers = _internal_headers(args)
    base_url = _base_url(args)
    if headers is not None and base_url != "":
        client = _client(args, base_url)
        try:
            close_remote(client, sid, headers, getattr(args, "reason", "cli"))
            print(f"远端已关闭 {sid}")
        except DshHttpError as exc:
            if exc.status != 404:  # 404 = 本来就不在，删除仍是幂等成功
                return _explain(exc)
            print(f"远端本来就没有 {sid}（204 语义：幂等成功）")
        except (DshNetworkError, DshConfigError) as exc:
            print(f"远端不可达（{exc}）：只清本地。", file=sys.stderr)
        finally:
            client.close()
    else:
        print("没有内部令牌或平台地址：只清本地，不关远端。", file=sys.stderr)

    removed = forget(sid)
    print(f"{'已从本地移除' if removed else '本地本来就没有'} {sid}")
    return EXIT_OK


def run_session(args: argparse.Namespace) -> int:
    action = getattr(args, "action", None)
    if action == "ls":
        return _ls(args)
    if action == "resume":
        return _resume(args)
    if action == "close":
        return _close(args)
    print(
        "用法：dsh session ls [--online] | dsh session resume <sid> [--offline] | dsh session close <sid>|--all",
        file=sys.stderr,
    )
    return EXIT_USAGE