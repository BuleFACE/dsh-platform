"""`dsh event emit / ticker fire / task ls` 的行为验收（B29-I57）。"""

from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

from dsh_cli import credentials
from dsh_cli.__main__ import all_commands, main
from dsh_cli.org import EXIT_AUTH, EXIT_OK, EXIT_USAGE, _new_ulid

EVENT_OK = {"eventId": "01JEVT", "seq": 42, "duplicate": False}
TICKER_OK = {
    "fired": 1,
    "events": [{"eventId": "01JEVT", "scheduleId": "sch_1", "fireAt": "2026-12-04T09:30:00.000Z"}],
}
TASKS_PAGE1 = {
    "items": [
        {"taskId": "tsk_1", "title": "本周晨会汇总", "status": "created", "assigneeId": "agt_1", "dueAt": "2026-12-05T01:00:00.000Z"},
    ],
    "nextCursor": "c-2",
    "hasMore": True,
}
TASKS_PAGE2 = {
    "items": [
        {"taskId": "tsk_2", "title": "周报归档", "status": "done", "assigneeId": "u-1", "dueAt": None},
    ],
    "nextCursor": None,
    "hasMore": False,
}


class FakePlatform:
    def __init__(self) -> None:
        self.calls: list[dict[str, object]] = []
        self.event_status = 200
        self.event_payload: dict = EVENT_OK
        self.ticker_payload: dict = TICKER_OK
        self.task_pages: list[dict] = [TASKS_PAGE1, TASKS_PAGE2]
        fake = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args: object) -> None:
                pass

            def _json(self, status: int, payload: dict) -> None:
                body = json.dumps(payload).encode()
                self.send_response(status)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def _exchange(self) -> None:
                self._json(
                    200,
                    {
                        "accessToken": "at-1",
                        "tokenType": "Bearer",
                        "expiresIn": 3600,
                        "orgId": "org-a",
                        "roles": ["owner"],
                        "scope": ["event:write", "ticker:fire", "task:rw"],
                    },
                )

            def do_POST(self) -> None:  # noqa: N802
                length = int(self.headers.get("content-length") or 0)
                raw = self.rfile.read(length) if length else b""
                path = self.path.split("?")[0]
                fake.calls.append(
                    {
                        "method": "POST",
                        "path": self.path,
                        "authorization": self.headers.get("authorization"),
                        "body": json.loads(raw) if raw else None,
                    }
                )
                if path == "/v1/auth/exchange":
                    return self._exchange()
                if path == "/v1/events":
                    return self._json(fake.event_status, fake.event_payload)
                if path == "/v1/ticker/fire":
                    return self._json(200, fake.ticker_payload)
                return self._json(404, {"error": {"code": "NOT_FOUND", "message": "no route"}})

            def do_GET(self) -> None:  # noqa: N802
                fake.calls.append(
                    {
                        "method": "GET",
                        "path": self.path,
                        "authorization": self.headers.get("authorization"),
                    }
                )
                path = self.path.split("?")[0]
                if path != "/v1/tasks":
                    return self._json(404, {"error": {"code": "NOT_FOUND", "message": "no route"}})
                cursor = "c-2" in self.path
                return self._json(200, fake.task_pages[1] if cursor else fake.task_pages[0])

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

    def calls_to(self, method: str, path: str) -> list[dict[str, object]]:
        return [c for c in self.calls if c["method"] == method and str(c["path"]).split("?")[0] == path]


@pytest.fixture(autouse=True)
def isolated_home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    home = tmp_path / "dsh-home"
    monkeypatch.setenv("DSH_HOME", str(home))
    monkeypatch.delenv("DSH_ORG", raising=False)
    monkeypatch.delenv("DSH_BASE_URL", raising=False)
    return home


@pytest.fixture
def platform():
    with FakePlatform() as fake:
        yield fake


def login(base_url: str, org: str = "org-a") -> None:
    credentials.save(
        credentials.Credentials(
            base_url=base_url,
            portal_token="portal-1",
            access_token="at-0",
            org_id=org,
            roles=["owner"],
            scope=["event:write", "ticker:fire", "task:rw"],
            expires_at=1_900_000_000.0,
            saved_at=1_800_000_000.0,
        ),
        force_plaintext=True,
    )


# ───────────────────────── 注册面 ─────────────────────────


def test_three_commands_are_registered():
    table = all_commands()
    for command in ("event", "ticker", "task"):
        assert command in table, f"{command} 应该由 org.py 自注册进命令表"


# ───────────────────────── event emit ─────────────────────────


def test_emit_body_is_org_event_verbatim(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    capsys.readouterr()
    code = main(["event", "emit", "--type", "business.project-risk", "--base-url", platform.base_url])
    out = capsys.readouterr().out
    assert code == EXIT_OK
    assert "01JEVT" in out and "seq=42" in out

    body = platform.calls_to("POST", "/v1/events")[0]["body"]
    assert set(body) == {
        "event_id",
        "type",
        "org_id",
        "domain",
        "subject_ref",
        "idempotency_key",
    }, "OrgEvent 原文 snake_case；occurred_at / principal 缺省不发（由服务端按令牌补齐）"
    assert body["type"] == "business.project-risk"
    assert body["domain"] == "business", "domain 缺省取 type 第一段"
    assert body["org_id"] == "org-a", "org 缺省取登录时记住的组织"
    assert body["subject_ref"] == "org:org-a", "subject 缺省 org:<orgId>"
    assert body["event_id"] == body["idempotency_key"], "幂等键缺省取 event_id"
    assert len(body["event_id"]) == 26
    assert set(body["event_id"]) <= set("0123456789ABCDEFGHJKMNPQRSTVWXYZ"), "必须是 Crockford Base32"
    assert "principal" not in body, "EventsController：body 给了 principal 就必须与令牌一致，否则 403；默认不发"
    assert platform.calls_to("POST", "/v1/events")[0]["authorization"] == "Bearer at-1"


def test_emit_overrides(platform: FakePlatform):
    login(platform.base_url)
    assert main(
        [
            "event",
            "emit",
            "--type",
            "org.morning",
            "--subject",
            "task:tsk_9",
            "--org",
            "org-b",
            "--principal",
            "agent:agt_7",
            "--idempotency-key",
            "demo-1",
            "--event-id",
            "01J000000000000000000000AB",
            "--occurred-at",
            "2026-12-04T01:00:00.000Z",
            "--base-url",
            platform.base_url,
        ]
    ) == EXIT_OK
    body = platform.calls_to("POST", "/v1/events")[0]["body"]
    assert body["subject_ref"] == "task:tsk_9" and body["org_id"] == "org-b"
    assert body["principal"] == {"type": "agent", "id": "agt_7"}
    assert body["occurred_at"] == "2026-12-04T01:00:00.000Z"
    assert body["idempotency_key"] == "demo-1" and body["event_id"] == "01J000000000000000000000AB"
    assert body["domain"] == "org"


def test_emit_rejects_malformed_principal(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    capsys.readouterr()
    assert main(
        ["event", "emit", "--type", "org.morning", "--principal", "u-1234", "--base-url", platform.base_url]
    ) == EXIT_USAGE
    assert "type:id" in capsys.readouterr().err
    assert platform.calls == []


def test_emit_duplicate_is_reported(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    platform.event_payload = {"eventId": "01JEVT", "seq": 42, "duplicate": True}
    capsys.readouterr()
    assert main(["event", "emit", "--type", "org.morning", "--base-url", platform.base_url]) == EXIT_OK
    assert "幂等命中" in capsys.readouterr().out


def test_emit_dry_run_sends_nothing(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    capsys.readouterr()
    assert main(["event", "emit", "--type", "org.morning", "--dry-run", "--base-url", platform.base_url]) == EXIT_OK
    out = capsys.readouterr().out
    assert json.loads(out.split("\n（--dry-run")[0])["type"] == "org.morning"
    assert platform.calls == [], "--dry-run 不许发任何请求（连 exchange 都不该有）"


def test_emit_rejects_type_without_domain(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    capsys.readouterr()
    assert main(["event", "emit", "--type", "morning", "--base-url", platform.base_url]) == EXIT_USAGE
    assert "域前缀" in capsys.readouterr().err
    assert platform.calls == []


def test_emit_without_login(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    capsys.readouterr()
    assert main(["event", "emit", "--type", "org.morning", "--base-url", platform.base_url]) == EXIT_AUTH
    assert "未登录" in capsys.readouterr().err


# ───────────────────────── ticker fire ─────────────────────────


def test_fire_body_and_render(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    capsys.readouterr()
    code = main(["ticker", "fire", "--base-url", platform.base_url])
    out = capsys.readouterr().out
    assert code == EXIT_OK
    assert "触发完成：1 条" in out and "sch_1" in out
    body = platform.calls_to("POST", "/v1/ticker/fire")[0]["body"]
    assert body == {"orgId": "org-a", "scheduleId": None, "at": None}, "缺省就是 null，不是空串"


def test_fire_with_schedule_and_at(platform: FakePlatform):
    login(platform.base_url)
    assert main(
        ["ticker", "fire", "--schedule", "sch_9", "--at", "2026-12-04T01:00:00.000Z", "--base-url", platform.base_url]
    ) == EXIT_OK
    body = platform.calls_to("POST", "/v1/ticker/fire")[0]["body"]
    assert body["scheduleId"] == "sch_9" and body["at"] == "2026-12-04T01:00:00.000Z"


def test_fire_zero_events_is_honest(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    platform.ticker_payload = {"fired": 0, "events": []}
    capsys.readouterr()
    assert main(["ticker", "fire", "--base-url", platform.base_url]) == EXIT_OK
    assert "0 条" in capsys.readouterr().out


def test_fire_json(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    capsys.readouterr()
    assert main(["ticker", "fire", "--json", "--base-url", platform.base_url]) == EXIT_OK
    assert json.loads(capsys.readouterr().out)["fired"] == 1


# ───────────────────────── task ls ─────────────────────────


def test_task_ls_table_and_params(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    capsys.readouterr()
    code = main(
        [
            "task",
            "ls",
            "--status",
            "created",
            "--assignee",
            "agt_1",
            "--due-before",
            "2026-12-06T00:00:00.000Z",
            "--base-url",
            platform.base_url,
        ]
    )
    out = capsys.readouterr().out
    assert code == EXIT_OK
    assert "tsk_1" in out and "待开始" in out and "本周晨会汇总" in out
    assert "hasMore=True" in out and "c-2" in out
    path = str(platform.calls_to("GET", "/v1/tasks")[0]["path"])
    assert "status=created" in path and "assigneeId=agt_1" in path and "dueBefore=2026-12-06" in path


def test_task_ls_empty(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    platform.task_pages = [{"items": [], "nextCursor": None, "hasMore": False}]
    capsys.readouterr()
    assert main(["task", "ls", "--base-url", platform.base_url]) == EXIT_OK
    assert "没有匹配的任务" in capsys.readouterr().out


def test_task_ls_all_follows_cursor(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    capsys.readouterr()
    assert main(["task", "ls", "--all", "--base-url", platform.base_url]) == EXIT_OK
    out = capsys.readouterr().out
    assert "tsk_1" in out and "tsk_2" in out and "翻了 2 页" in out
    paths = [str(c["path"]) for c in platform.calls_to("GET", "/v1/tasks")]
    assert len(paths) == 2 and "cursor=c-2" in paths[1]


def test_task_ls_json(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    capsys.readouterr()
    assert main(["task", "ls", "--json", "--base-url", platform.base_url]) == EXIT_OK
    assert json.loads(capsys.readouterr().out)["nextCursor"] == "c-2"


def test_ulid_is_26_crockford_chars():
    ulid = _new_ulid(1_800_000_000.0)
    assert len(ulid) == 26
    assert set(ulid) <= set("0123456789ABCDEFGHJKMNPQRSTVWXYZ")
    assert ulid[:10] == _new_ulid(1_800_000_000.0)[:10], "同一毫秒的时间前缀必须一致（可按时间排序）"
