"""I59 高层封装的行为验收：`TasksClient` / `EventsClient` / `SessionsClient`。

三条重点（也是这三层存在的理由）：
1. **不另建 HTTP 层**：所有调用都走 `DshClient.request()`——测试里用真的 `DshClient`
   打假服务，exchange / 401 重放这些 I51 的行为自动继承，不需要在这层重测。
2. **契约里最容易写歪的字段**在本地挡掉（状态机跃迁、assigneeType 成对、principal 不冒充）。
3. **内部端点 fail-closed**：没给内部令牌时，`SessionsClient` 一个请求都不发。
"""

from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from dsh_sdk import (
    DshClient,
    DshConfigError,
    DshHttpError,
    EventsClient,
    SessionsClient,
    TasksClient,
    build_event,
    new_event_id,
)

TASK = {
    "taskId": "tsk_1",
    "orgId": "org-a",
    "status": "created",
    "createdBy": "u-1234",
    "createdAt": "2026-12-04T09:30:00.000Z",
    "title": "本周晨会汇总",
    "goal": "",
    "acceptance": "",
    "dueAt": None,
}
TRACE = {
    "sessionId": "s-1",
    "orgId": "org-a",
    "viewer": {"type": "system", "id": "butler:org-a"},
    "runStatus": "completed",
    "steps": [{"index": 0, "kind": "tool", "title": "task.create", "durationMs": 12}],
    "totals": {"steps": 1, "toolCalls": 1, "spanMs": 3400},
    "truncated": False,
    "trigger": {"source": "org-event"},
}


class FakePlatform:
    def __init__(self) -> None:
        self.calls: list[dict[str, object]] = []
        self.task_list_pages: list[dict] = [
            {"items": [{"taskId": "tsk_1"}, {"taskId": "tsk_2"}], "nextCursor": "c-2", "hasMore": True},
            {"items": [{"taskId": "tsk_3"}], "nextCursor": None, "hasMore": False},
        ]
        fake = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args: object) -> None:
                pass

            def _json(self, status: int, payload: dict | None) -> None:
                body = b"" if payload is None else json.dumps(payload).encode()
                self.send_response(status)
                if payload is not None:
                    self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def _record(self, method: str) -> bytes:
                length = int(self.headers.get("content-length") or 0)
                raw = self.rfile.read(length) if length else b""
                fake.calls.append(
                    {
                        "method": method,
                        "path": self.path,
                        "authorization": self.headers.get("authorization"),
                        "internal": self.headers.get("x-internal-token"),
                        "body": json.loads(raw) if raw else None,
                    }
                )
                return raw

            def do_POST(self) -> None:  # noqa: N802
                self._record("POST")
                path = self.path.split("?")[0]
                if path == "/v1/auth/exchange":
                    return self._json(200, {"accessToken": "at-1", "tokenType": "Bearer", "expiresIn": 3600,
                                            "orgId": "org-a", "roles": ["owner"],
                                            "scope": ["task:rw", "event:write", "session:read"]})
                if path == "/v1/tasks":
                    return self._json(201, TASK)
                if path.endswith("/status"):
                    return self._json(200, {"taskId": "tsk_1", "from": "created", "to": "in_progress",
                                            "updatedAt": "2026-12-04T10:00:00.000Z"})
                if path == "/v1/events":
                    return self._json(201, {"eventId": "01J", "seq": 7, "duplicate": False})
                if path == "/internal/sessions":
                    return self._json(200, {"sessionId": "s-9", "userId": "u-1", "model": "dsh-default"})
                if path.endswith("/bind"):
                    return self._json(200, {"sessionId": "s-1", "principal": "butler:org-a",
                                            "patchGeneration": 3, "boundAt": "2026-12-04T10:00:00.000Z",
                                            "plugins": []})
                return self._json(404, {"error": {"code": "NOT_FOUND", "message": "no route"}})

            def do_GET(self) -> None:  # noqa: N802
                self._record("GET")
                path = self.path.split("?")[0]
                if path == "/v1/tasks":
                    return self._json(200, fake.task_list_pages[1] if "cursor=c-2" in self.path else fake.task_list_pages[0])
                if path == "/v1/tasks/tsk_404":
                    return self._json(404, {"error": {"code": "TASK_NOT_FOUND", "message": "gone"}})
                if path.startswith("/v1/tasks/"):
                    return self._json(200, TASK)
                if path.endswith("/trace"):
                    return self._json(200, TRACE)
                if path.endswith("/agui/events"):
                    return self._json(200, {"sessionId": "s-1", "events": [], "cursor": 0,
                                            "canonicalSequence": 0, "nextAfterSequence": 0,
                                            "hasMore": False, "resyncRequired": False})
                if path.endswith("/bind"):
                    return self._json(200, {"sessionId": "s-1", "principal": "butler:org-a",
                                            "patchGeneration": 3, "boundAt": "2026-12-04T10:00:00.000Z"})
                return self._json(404, {"error": {"code": "NOT_FOUND", "message": "no route"}})

            def do_DELETE(self) -> None:  # noqa: N802
                self._record("DELETE")
                self.send_response(204)
                self.send_header("content-length", "0")
                self.end_headers()

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)

    def __enter__(self) -> "FakePlatform":
        self._thread.start()
        return self

    def __exit__(self, *exc: object) -> None:
        self._server.shutdown()
        self._server.server_close()
        self._thread.join(timeout=5)

    @property
    def base_url(self) -> str:
        host, port = self._server.server_address[:2]
        return f"http://{host}:{port}"

    def calls_of(self, method: str) -> list[dict[str, object]]:
        return [c for c in self.calls if c["method"] == method]


@pytest.fixture
def platform():
    with FakePlatform() as fake:
        yield fake


@pytest.fixture
def client(platform: FakePlatform):
    sdk = DshClient(platform.base_url, portal_token="portal-1")
    yield sdk
    sdk.close()


# ───────────────────────── TasksClient ─────────────────────────


def test_tasks_create_body_and_status_path(platform: FakePlatform, client: DshClient):
    tasks = TasksClient(client)
    created = tasks.create(
        title=" 本周晨会汇总 ", assignee_type="agent", assignee_id="agt_1", due_at=None
    )
    assert created["taskId"] == "tsk_1"
    body = platform.calls_of("POST")[-1]["body"]
    assert body == {
        "title": "本周晨会汇总",
        "goal": "",
        "acceptance": "",
        "dueAt": None,
        "assigneeType": "agent",
        "assigneeId": "agt_1",
    }, "dueAt 缺省是 null（不是空串），title 去空白"


def test_tasks_requires_paired_assignee(client: DshClient):
    tasks = TasksClient(client)
    with pytest.raises(ValueError, match="成对"):
        tasks.create(title="x", assignee_id="agt_1")
    with pytest.raises(ValueError, match="assigneeType"):
        tasks.create(title="x", assignee_type="robot", assignee_id="r-1")


def test_tasks_status_machine_is_forward_only(platform: FakePlatform, client: DshClient):
    tasks = TasksClient(client)
    tasks.set_status("tsk_1", "in_progress", from_status="created")
    body = platform.calls_of("POST")[-1]["body"]
    assert body == {"to": "in_progress", "note": ""}
    with pytest.raises(ValueError, match="只顺向"):
        tasks.set_status("tsk_1", "done", from_status="created")
    with pytest.raises(ValueError, match="终态"):
        tasks.set_status("tsk_1", "in_progress", from_status="done")
    with pytest.raises(ValueError, match="to 只能是"):
        tasks.set_status("tsk_1", "archived")


def test_tasks_list_params_and_iter_all(platform: FakePlatform, client: DshClient):
    tasks = TasksClient(client)
    page = tasks.list(status="created", assignee_id="agt_1", due_before="2026-12-06T00:00:00.000Z", limit=5)
    assert page["hasMore"] is True
    path = str(platform.calls_of("GET")[-1]["path"])
    assert "status=created" in path and "assigneeId=agt_1" in path and "limit=5" in path

    ids = [item["taskId"] for item in tasks.iter_all(page_limit=2)]
    assert ids == ["tsk_1", "tsk_2", "tsk_3"], "iter_all 必须顺 nextCursor 翻完"


def test_tasks_get_propagates_http_error(platform: FakePlatform, client: DshClient):
    tasks = TasksClient(client)
    with pytest.raises(DshHttpError) as info:
        tasks.get("tsk_404")
    assert info.value.status == 404 and info.value.code == "TASK_NOT_FOUND"


# ───────────────────────── EventsClient ─────────────────────────


def test_build_event_fills_defaults():
    event = build_event(type="business.project-risk", org_id="org-a", now=1_800_000_000.0)
    assert event["domain"] == "business"
    assert event["subject_ref"] == "org:org-a"
    assert event["idempotency_key"] == event["event_id"]
    assert len(event["event_id"]) == 26
    assert event["occurred_at"] == "2027-01-15T08:00:00.000Z"
    assert "principal" not in event, "principal 缺省不发（服务端按令牌补齐）"


def test_build_event_validates_domain_and_type():
    with pytest.raises(ValueError, match="domain 只能是"):
        build_event(type="finance.invoice", org_id="org-a")
    with pytest.raises(ValueError, match="不一致"):
        build_event(type="org.morning", org_id="org-a", domain="business")
    with pytest.raises(ValueError, match="<domain>"):
        build_event(type="morning", org_id="org-a")
    with pytest.raises(ValueError, match="org_id"):
        build_event(type="org.morning", org_id="  ")


def test_build_event_principal_forms():
    assert build_event(type="org.morning", org_id="org-a", principal="agent:agt_1")["principal"] == {
        "type": "agent",
        "id": "agt_1",
    }
    assert build_event(type="org.morning", org_id="org-a", principal={"type": "user", "id": "u-1"})["principal"] == {
        "type": "user",
        "id": "u-1",
    }
    with pytest.raises(ValueError, match="type:id"):
        build_event(type="org.morning", org_id="org-a", principal="u-1")


def test_emit_sends_verbatim(platform: FakePlatform, client: DshClient):
    events = EventsClient(client)
    event = build_event(type="org.morning", org_id="org-a", event_id=new_event_id(1_800_000_000.0))
    payload = events.emit(event)
    assert payload["seq"] == 7
    sent = platform.calls_of("POST")[-1]["body"]
    assert sent == event, "一个字节都不改：不加壳、不改名、不排序"


def test_emit_rejects_broken_envelope(platform: FakePlatform, client: DshClient):
    events = EventsClient(client)
    with pytest.raises(ValueError, match="缺字段"):
        events.emit({"event_id": new_event_id(), "type": "org.morning"})
    with pytest.raises(ValueError, match="ULID"):
        events.emit({**build_event(type="org.morning", org_id="org-a"), "event_id": "not-a-ulid"})
    assert platform.calls_of("POST") == [], "本地拦下的不许发请求"


def test_emit_event_one_shot(platform: FakePlatform, client: DshClient):
    events = EventsClient(client)
    assert events.emit_event(type="task.created", org_id="org-a")["duplicate"] is False
    body = platform.calls_of("POST")[-1]["body"]
    assert body["domain"] == "task" and body["type"] == "task.created"


# ───────────────────────── SessionsClient ─────────────────────────


def test_sessions_without_token_fails_closed(platform: FakePlatform, client: DshClient):
    sessions = SessionsClient(client)
    assert sessions.has_internal_token is False
    with pytest.raises(DshConfigError, match="internal_token"):
        sessions.get_binding("s-1")
    assert platform.calls == [], "缺令牌时一个请求都不发"


def test_sessions_internal_token_goes_on_header(platform: FakePlatform, client: DshClient):
    sessions = SessionsClient(client, internal_token="internal-1")
    binding = sessions.get_binding("s-1")
    assert binding["principal"] == "butler:org-a"
    call = platform.calls_of("GET")[-1]
    assert call["internal"] == "internal-1"
    assert call["authorization"] is None, "内部端点不复用平台令牌"


def test_sessions_open_and_close(platform: FakePlatform, client: DshClient):
    sessions = SessionsClient(client, internal_token="internal-1")
    handle = sessions.open(user_id="u-1", metadata={"agentPreset": "prs_1"})
    assert handle["sessionId"] == "s-9"
    body = platform.calls_of("POST")[-1]["body"]
    assert body == {"userId": "u-1", "model": "dsh-default", "metadata": {"agentPreset": "prs_1"}}

    assert sessions.close("s-9", reason="demo") is True
    delete = platform.calls_of("DELETE")[-1]
    assert str(delete["path"]).startswith("/internal/sessions/s-9?reason=demo")


def test_sessions_bind_body(platform: FakePlatform, client: DshClient):
    sessions = SessionsClient(client, internal_token="internal-1")
    sessions.bind("s-1", principal="butler:org-a", entries=[{"pluginId": "task@1"}])
    body = platform.calls_of("POST")[-1]["body"]
    assert body == {"principal": "butler:org-a", "entries": [{"pluginId": "task@1"}]}
    with pytest.raises(ValueError, match="principal"):
        sessions.bind("s-1", principal=" ")


def test_sessions_trace_and_events_params(platform: FakePlatform, client: DshClient):
    sessions = SessionsClient(client, internal_token="internal-1")
    trace = sessions.trace("s-1", limit=5)
    assert trace["totals"]["steps"] == 1 and trace["trigger"]["source"] == "org-event"
    assert "limit=5" in str(platform.calls_of("GET")[-1]["path"])

    sessions.events("s-1", limit=10, after_sequence=3)
    path = str(platform.calls_of("GET")[-1]["path"])
    assert "limit=10" in path and "afterSequence=3" in path

    with pytest.raises(ValueError, match="二选一"):
        sessions.events("s-1", after_sequence=3, after_cursor="c-1")
