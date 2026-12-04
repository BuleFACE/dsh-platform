"""会话面高层封装（B29-I59）：C1 内部三端点 + C2 绑定 + C5 观测（契约 §3.3）。

这一层比 `tasks`/`events` 多一个东西：**它要带内部令牌**。契约 C1/C2 明写"只认
`X-Internal-Token`，不复用 facade.apiKey"，所以构造时把令牌给进来，没给就当场
`DshConfigError`——**不发给服务端再等 401**（少一次往返，也不会把空头塞进请求）。

三组动作，按契约分组，不掺在一起：

- C1 内部：`open()` / `close()`
- C2 绑定：`get_binding()` / `bind()`
- C5 观测：`trace()` / `events()`（`trace` 是聚合视图，`events` 是原始 AG-UI 事件）

`trace()` 的返回结构以 `c7/trace.controller.ts` 为准（I48/I49）：`{sessionId, orgId, viewer,
runStatus, steps[], totals{steps,toolCalls,spanMs?}, truncated, trigger?, degraded?}`。
这里**不重排、不裁剪**——排版是 CLI 的事（`dsh agent trace`），SDK 只负责拿到。
"""

from __future__ import annotations

from typing import Any, Mapping

from .client import DshClient, DshResponse
from .errors import DshConfigError

__all__ = ["SessionsClient"]

SESSIONS_PATH = "/v1/sessions"
INTERNAL_SESSIONS_PATH = "/internal/sessions"


class SessionsClient:
    """C1 / C2 / C5。内部令牌在构造时给，缺失就报错（fail-closed）。"""

    def __init__(self, client: DshClient, *, internal_token: str | None = None) -> None:
        self._client = client
        self._internal_token = (internal_token or "").strip() or None

    @property
    def has_internal_token(self) -> bool:
        return self._internal_token is not None

    # ───────────────────────── C1 内部会话 ─────────────────────────

    def open(
        self,
        *,
        user_id: str,
        model: str = "dsh-default",
        session_id: str | None = None,
        metadata: Mapping[str, Any] | None = None,
        resume: bool | None = None,
    ) -> dict[str, Any]:
        """`POST /internal/sessions`（body = `SessionOpenRequest`，字段以 shared 的 `engine/types.ts` 为准）。"""
        if not (user_id or "").strip():
            raise ValueError("user_id 必填（C1 的 SessionOpenRequest.userId）")
        body: dict[str, Any] = {"userId": user_id.strip(), "model": model}
        if session_id:
            body["sessionId"] = session_id
        if metadata:
            body["metadata"] = dict(metadata)
        if resume is not None:
            body["resume"] = bool(resume)
        return self._json(
            self._client.request(
                "POST",
                INTERNAL_SESSIONS_PATH,
                json_body=body,
                auth="none",
                headers=self._headers(),
            )
        )

    def close(self, session_id: str, *, reason: str = "sdk") -> bool:
        """`DELETE /internal/sessions/:id?reason=`（204 幂等）。返回是否真的拿到了 204。"""
        if not session_id:
            raise ValueError("session_id 必填")
        response = self._client.request(
            "DELETE",
            f"{INTERNAL_SESSIONS_PATH}/{session_id}",
            params={"reason": reason},
            auth="none",
            headers=self._headers(),
        )
        return response.status == 204

    # ───────────────────────── C2 绑定 ─────────────────────────

    def get_binding(self, session_id: str) -> dict[str, Any]:
        """`GET /v1/sessions/:sid/bind`（`X-Internal-Token`）。响应不含明文/哈希/salt。"""
        if not session_id:
            raise ValueError("session_id 必填")
        return self._json(
            self._client.request(
                "GET",
                f"{SESSIONS_PATH}/{session_id}/bind",
                auth="none",
                headers=self._headers(),
            )
        )

    def bind(self, session_id: str, *, principal: str, entries: list[Mapping[str, Any]] | None = None) -> dict[str, Any]:
        """`POST /v1/sessions/:sid/bind`。`409 SESSION_BUSY` 表示在途 turn，绑定下一轮生效。"""
        if not session_id:
            raise ValueError("session_id 必填")
        if not (principal or "").strip():
            raise ValueError("principal 必填（例如 butler:org-a / u-1234）")
        body: dict[str, Any] = {"principal": principal.strip(), "entries": [dict(e) for e in (entries or [])]}
        return self._json(
            self._client.request(
                "POST",
                f"{SESSIONS_PATH}/{session_id}/bind",
                json_body=body,
                auth="none",
                headers=self._headers(),
            )
        )

    # ───────────────────────── C5 观测 ─────────────────────────

    def trace(self, session_id: str, *, limit: int | None = None) -> dict[str, Any]:
        """`GET /v1/sessions/:sid/trace`（聚合视图；query 只有 `limit`）。"""
        if not session_id:
            raise ValueError("session_id 必填")
        params = {} if limit is None else {"limit": str(int(limit))}
        return self._json(
            self._client.request(
                "GET",
                f"{SESSIONS_PATH}/{session_id}/trace",
                params=params or None,
                auth="none",
                headers=self._headers(),
            )
        )

    def events(
        self,
        session_id: str,
        *,
        limit: int | None = None,
        after_sequence: int | None = None,
        after_cursor: str | None = None,
    ) -> dict[str, Any]:
        """`GET /v1/sessions/:sid/agui/events`（原始事件；`afterSequence` / `afterCursor` 二选一）。"""
        if not session_id:
            raise ValueError("session_id 必填")
        if after_sequence is not None and after_cursor:
            raise ValueError("after_sequence 与 after_cursor 二选一（契约 §3.3-C5 的两种游标）")
        params: dict[str, str] = {}
        if limit is not None:
            params["limit"] = str(int(limit))
        if after_sequence is not None:
            params["afterSequence"] = str(int(after_sequence))
        if after_cursor:
            params["afterCursor"] = after_cursor
        return self._json(
            self._client.request(
                "GET",
                f"{SESSIONS_PATH}/{session_id}/agui/events",
                params=params or None,
                auth="none",
                headers=self._headers(),
            )
        )

    # ───────────────────────── 内部 ─────────────────────────

    def _headers(self) -> dict[str, str]:
        if self._internal_token is None:
            raise DshConfigError(
                "这组端点是内部端点（C1/C2/C5）：构造 SessionsClient 时要给 internal_token（X-Internal-Token）"
            )
        return {"x-internal-token": self._internal_token}

    @staticmethod
    def _json(response: DshResponse) -> dict[str, Any]:
        payload = response.json()
        if not isinstance(payload, dict):
            raise ValueError(f"会话端点应回对象（§3.3），收到 {type(payload).__name__}")
        return payload
