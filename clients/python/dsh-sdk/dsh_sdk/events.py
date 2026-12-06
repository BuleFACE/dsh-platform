"""组织事件面高层封装（B29-I59）：`POST /v1/events`（契约 §3.2-B4）。

信封形状归 D-3（`@dsh/shared` 的 `validateOrgEvent`），**这里只做"本地能一眼看出错"的那几条**，
真正权威的校验在服务端。分成三样东西，是有意的：

- `build_event(...)`：把人给的少量参数补成完整 `OrgEvent`（生成 ULID、补 `occurred_at`、`domain` 取前缀）。
  返回普通 dict，**调用方可以改**（改完自己 `emit`）。
- `emit(event)`：原样 `POST`，一个字节都不改（不加壳、不改名——契约明写）。
- `emit_event(...)`：`build_event` + `emit` 的合体，演示/脚本最常用。

`principal` 的坑写在 `build_event` 的注释里：**默认不发**这个键，服务端按令牌补齐；
给了但与令牌不一致会 403 `FORBIDDEN_POLICY`（I32 的口径：主体由令牌决定，body 不得冒充）。
"""

from __future__ import annotations

import secrets
import time
from typing import Any, Mapping

from .client import DshClient, DshResponse

__all__ = ["DOMAINS", "EVENTS_PATH", "EventsClient", "build_event", "new_event_id"]

EVENTS_PATH = "/v1/events"

DOMAINS: tuple[str, ...] = ("business", "org", "task")
"""D-3 的 domain 闭集。第 4 个即缺陷。"""

_CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

_REQUIRED_KEYS: tuple[str, ...] = ("event_id", "type", "org_id", "domain", "subject_ref", "occurred_at", "idempotency_key")


def new_event_id(now: float | None = None) -> str:
    """26 位 ULID（48bit 毫秒 + 80bit 随机，Crockford Base32，天然按时间有序）。"""
    millis = int((time.time() if now is None else now) * 1000)
    value = (millis & ((1 << 48) - 1)) << 80 | secrets.randbits(80)
    return "".join(_CROCKFORD[(value >> shift) & 0x1F] for shift in range(125, -1, -5))


def _now_iso(now: float | None = None) -> str:
    seconds = time.time() if now is None else now
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(seconds)) + ".000Z"


def build_event(
    *,
    type: str,
    org_id: str,
    subject_ref: str | None = None,
    domain: str | None = None,
    event_id: str | None = None,
    idempotency_key: str | None = None,
    occurred_at: str | None = None,
    principal: str | Mapping[str, str] | None = None,
    now: float | None = None,
) -> dict[str, Any]:
    """补全一条 `OrgEvent`（snake_case 原文，不加壳）。

    - `domain` 缺省取 `type` 的第一段；必须是 `business/org/task` 之一。
    - `subject_ref` 缺省 `org:<org_id>`。
    - `idempotency_key` 缺省取 `event_id`（同 id 重发在 JetStream 侧被 `Nats-Msg-Id` 折掉）。
    - `principal` **缺省不发**：I32 的 `EventsController` 会用令牌主体补齐；
      给了就必须与令牌一致（`"user:u-1234"` 或 `{"type","id"}`），否则服务端 403 `FORBIDDEN_POLICY`。
    """
    type_text = (type or "").strip()
    if "." not in type_text:
        raise ValueError("type 要写成 <domain>.<name>，例如 org.morning / business.project-risk")
    inferred = type_text.split(".", 1)[0]
    domain_text = (domain or inferred).strip()
    if domain_text not in DOMAINS:
        raise ValueError(f"domain 只能是 {'/'.join(DOMAINS)}，收到 {domain_text!r}")
    if not type_text.startswith(domain_text + "."):
        raise ValueError(f"domain({domain_text}) 与 type 前缀({type_text}) 不一致")
    if not (org_id or "").strip():
        raise ValueError("org_id 必填")

    event: dict[str, Any] = {
        "event_id": (event_id or "").strip() or new_event_id(now),
        "type": type_text,
        "org_id": org_id.strip(),
        "domain": domain_text,
        "subject_ref": (subject_ref or "").strip() or f"org:{org_id.strip()}",
        "occurred_at": (occurred_at or "").strip() or _now_iso(now),
        "idempotency_key": (idempotency_key or "").strip(),
    }
    if event["idempotency_key"] == "":
        event["idempotency_key"] = event["event_id"]

    if principal is not None:
        event["principal"] = _principal(principal)
    return event


def _principal(value: str | Mapping[str, str]) -> dict[str, str]:
    if isinstance(value, Mapping):
        kind = str(value.get("type") or "").strip()
        ident = str(value.get("id") or "").strip()
        if kind == "" or ident == "":
            raise ValueError("principal 必须是 {type, id}")
        return {"type": kind, "id": ident}
    kind, _, ident = str(value).partition(":")
    if ident.strip() == "":
        raise ValueError("principal 要写成 type:id，例如 user:u-1234")
    return {"type": kind.strip(), "id": ident.strip()}


class EventsClient:
    """`POST /v1/events`。要平台令牌（scope `event:write`）。"""

    def __init__(self, client: DshClient) -> None:
        self._client = client

    def emit(self, event: Mapping[str, Any]) -> dict[str, Any]:
        """原样发送（不改键、不排序、不加壳）。本地只挡"明显缺字段"。"""
        missing = [key for key in _REQUIRED_KEYS if not str(event.get(key) or "").strip()]
        if missing:
            raise ValueError(f"事件缺字段：{', '.join(missing)}")
        event_id = str(event["event_id"])
        if len(event_id) != 26 or set(event_id) - set(_CROCKFORD):
            raise ValueError(f"event_id 必须是 26 位 Crockford Base32（ULID），收到 {event_id!r}")
        return self._json(self._client.request("POST", EVENTS_PATH, json_body=dict(event)))

    def emit_event(self, **kwargs: Any) -> dict[str, Any]:
        """`build_event(**kwargs)` + `emit()`，一步到位。"""
        return self.emit(build_event(**kwargs))

    @staticmethod
    def _json(response: DshResponse) -> dict[str, Any]:
        payload = response.json()
        if not isinstance(payload, dict):
            raise ValueError(f"事件端点应回对象（§3.2-B4），收到 {type(payload).__name__}")
        return payload
