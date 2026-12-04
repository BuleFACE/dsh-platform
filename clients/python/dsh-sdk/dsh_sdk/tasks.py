"""任务面高层封装（B29-I59）：`POST /v1/tasks` 四端点 + §1.5 分页（契约 §3.2-B3）。

**这不是第二个 HTTP 层**：每个方法都只是把 `DshClient.request()` 的参数拼对、
把契约里的状态机/字段名挡在本地，然后原样返回服务端的 JSON。所以它天然继承
I51 的三条口径（exchange 换令牌、401 只重放一次、cookie jar 回写）。

为什么值得独立一层：契约里有两处"客户端很容易写歪"的东西，集中在这里就只错一次——

1. **状态机只顺向** `created → in_progress → done`，`done` 是终态。本地先挡掉非法跃迁，
   省掉一次注定 409 的往返（服务端仍会判，本地拦不是替代）。
2. **`assigneeType` 是 `agent|human`，`assigneeId` 是 `agt_…|u-…`**，两个字段必须成对给：
   只给 id 不给 type，服务端拒绝；这层替调用方把它们绑在一起。
"""

from __future__ import annotations

from typing import Any, Iterator, Mapping

from .client import DshClient, DshResponse

__all__ = ["TASK_STATUSES", "TASKS_PATH", "TasksClient"]

TASKS_PATH = "/v1/tasks"

TASK_STATUSES: tuple[str, ...] = ("created", "in_progress", "done")
"""状态机顺序即元组顺序：只能往后走一格，`done` 后面没有。"""

_ASSIGNEE_TYPES: tuple[str, ...] = ("agent", "human")

_TRANSITIONS: dict[str, tuple[str, ...]] = {
    "created": ("in_progress",),
    "in_progress": ("done",),
    "done": (),
}


def _require_assignee(assignee_type: str | None, assignee_id: str | None) -> None:
    if (assignee_type is None) != (assignee_id is None):
        raise ValueError("assigneeType 与 assigneeId 必须成对给（agent/human + agt_…/u-…）")
    if assignee_type is not None and assignee_type not in _ASSIGNEE_TYPES:
        raise ValueError(f"assigneeType 只能是 {'/'.join(_ASSIGNEE_TYPES)}，收到 {assignee_type!r}")


class TasksClient:
    """`/v1/tasks` 的四个动作。构造一次复用，内部不持有连接（`DshClient` 才是连接）。"""

    def __init__(self, client: DshClient) -> None:
        self._client = client

    # ───────────────────────── 写 ─────────────────────────

    def create(
        self,
        *,
        title: str,
        goal: str = "",
        acceptance: str = "",
        assignee_type: str | None = None,
        assignee_id: str | None = None,
        due_at: str | None = None,
    ) -> dict[str, Any]:
        """建任务。`due_at=None` 合法（表示无截止），不要传空串。"""
        if not isinstance(title, str) or title.strip() == "":
            raise ValueError("title 必填且不能为空")
        _require_assignee(assignee_type, assignee_id)
        body: dict[str, Any] = {
            "title": title.strip(),
            "goal": goal or "",
            "acceptance": acceptance or "",
            "dueAt": due_at,
        }
        if assignee_type is not None:
            body["assigneeType"] = assignee_type
            body["assigneeId"] = assignee_id
        return self._json(self._client.request("POST", TASKS_PATH, json_body=body))

    def set_status(self, task_id: str, to: str, *, from_status: str | None = None, note: str = "") -> dict[str, Any]:
        """改状态。给了 `from_status` 就先在本地判跃迁（省一次 409）；没给就交给服务端。"""
        if not task_id:
            raise ValueError("task_id 必填")
        if to not in TASK_STATUSES:
            raise ValueError(f"to 只能是 {'/'.join(TASK_STATUSES)}，收到 {to!r}")
        if from_status is not None:
            if from_status not in TASK_STATUSES:
                raise ValueError(f"from_status 只能是 {'/'.join(TASK_STATUSES)}，收到 {from_status!r}")
            allowed = _TRANSITIONS[from_status]
            if to not in allowed:
                raise ValueError(f"状态机只顺向：{from_status} → {'/'.join(allowed) or '（终态，无出口）'}")
        return self._json(
            self._client.request("POST", f"{TASKS_PATH}/{task_id}/status", json_body={"to": to, "note": note})
        )

    # ───────────────────────── 读 ─────────────────────────

    def get(self, task_id: str) -> dict[str, Any]:
        if not task_id:
            raise ValueError("task_id 必填")
        return self._json(self._client.request("GET", f"{TASKS_PATH}/{task_id}"))

    def list(
        self,
        *,
        status: str | None = None,
        assignee_id: str | None = None,
        due_before: str | None = None,
        limit: int | None = None,
        cursor: str | None = None,
    ) -> dict[str, Any]:
        """一页。返回 `{items, nextCursor, hasMore}` 原样（不替调用方拆）。"""
        if status is not None and status not in TASK_STATUSES:
            raise ValueError(f"status 只能是 {'/'.join(TASK_STATUSES)}，收到 {status!r}")
        params: dict[str, str] = {}
        if status:
            params["status"] = status
        if assignee_id:
            params["assigneeId"] = assignee_id
        if due_before:
            params["dueBefore"] = due_before
        if limit is not None:
            params["limit"] = str(int(limit))
        if cursor:
            params["cursor"] = cursor
        return self._json(self._client.request("GET", TASKS_PATH, params=params or None))

    def iter_all(
        self,
        *,
        page_limit: int | None = None,
        max_pages: int = 50,
        **filters: Any,
    ) -> Iterator[dict[str, Any]]:
        """顺 `nextCursor` 翻完，逐条吐 item。`max_pages` 是防后端游标坏掉的闸。"""
        cursor: str | None = None
        for _page in range(max(1, int(max_pages))):
            page = self.list(limit=page_limit, cursor=cursor, **filters)
            for item in page.get("items") or []:
                if isinstance(item, Mapping):
                    yield dict(item)
            nxt = page.get("nextCursor")
            if not page.get("hasMore") or not isinstance(nxt, str) or nxt == "":
                return
            cursor = nxt

    # ───────────────────────── 内部 ─────────────────────────

    @staticmethod
    def _json(response: DshResponse) -> dict[str, Any]:
        payload = response.json()
        if not isinstance(payload, dict):
            raise ValueError(f"任务端点应回对象（§3.2-B3），收到 {type(payload).__name__}")
        return payload
