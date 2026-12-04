"""`dsh agent register/trace/log` 的行为验收（B29-I56）。

假平台同时提供：`POST /v1/agents`（平台令牌）、`POST /v1/auth/exchange`（换令牌）、
`GET /v1/sessions/:sid/trace`、`GET /v1/sessions/:sid/agui/events`（内部令牌优先）。
"""

from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

from dsh_cli import credentials
from dsh_cli.__main__ import main
from dsh_cli.agents import EXIT_AUTH, EXIT_OK, EXIT_REMOTE_MISSING, EXIT_USAGE

TRACE = {
    "sessionId": "s-1",
    "orgId": "org-a",
    "viewer": {"type": "user", "id": "u-1"},
    "cursor": 12,
    "canonicalSequence": 12,
    "runStatus": "completed",
    "steps": [
        {"index": 0, "kind": "status", "title": "RUN_STARTED", "status": "running"},
        {"index": 1, "kind": "thinking", "title": "STEP_STARTED:plan", "name": "plan", "durationMs": 120},
        {"index": 2, "kind": "tool", "title": "task.create", "name": "task.create", "durationMs": 128},
        {"index": 3, "kind": "message", "title": "TEXT_MESSAGE_CONTENT", "durationMs": 40},
    ],
    "totals": {"steps": 4, "toolCalls": 1, "spanMs": 8400},
    "truncated": False,
    "trigger": {"source": "org-event", "eventId": "01JEVT", "wakeId": "wk-1"},
}

EVENTS = {
    "sessionId": "s-1",
    "events": [
        {"type": "RUN_STARTED"},
        {"type": "STEP_STARTED", "stepName": "plan"},
        {"type": "TEXT_MESSAGE_CONTENT", "delta": "你好"},
    ],
    "cursor": 3,
    "canonicalSequence": 3,
    "nextAfterSequence": 3,
    "hasMore": False,
    "resyncRequired": False,
}


class FakePlatform:
    def __init__(self) -> None:
        self.calls: list[dict[str, object]] = []
        self.trace_payload: dict = TRACE
        self.trace_status = 200
        self.events_payload: dict = EVENTS
        self.agents_status = 201
        self.agents_payload: dict = {
            "agentId": "agt_01J",
            "name": "晨会管家",
            "orgId": "org-a",
            "status": "active",
            "createdAt": "2026-12-04T09:30:00.000Z",
        }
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

            def do_POST(self) -> None:  # noqa: N802
                length = int(self.headers.get("content-length") or 0)
                raw = self.rfile.read(length) if length else b""
                fake.calls.append(
                    {
                        "method": "POST",
                        "path": self.path,
                        "authorization": self.headers.get("authorization"),
                        "body": json.loads(raw) if raw else None,
                    }
                )
                if self.path.startswith("/v1/auth/exchange"):
                    return self._json(
                        200,
                        {
                            "accessToken": "at-1",
                            "tokenType": "Bearer",
                            "expiresIn": 3600,
                            "orgId": "org-a",
                            "roles": ["owner"],
                            "scope": ["agent:rw", "session:read"],
                        },
                    )
                return self._json(fake.agents_status, fake.agents_payload)

            def do_GET(self) -> None:  # noqa: N802
                fake.calls.append(
                    {
                        "method": "GET",
                        "path": self.path,
                        "authorization": self.headers.get("authorization"),
                        "internal": self.headers.get("x-internal-token"),
                    }
                )
                path = self.path.split("?")[0]
                if path.endswith("/trace"):
                    return self._json(fake.trace_status, fake.trace_payload)
                if path.endswith("/agui/events"):
                    return self._json(200, fake.events_payload)
                return self._json(404, {"error": {"code": "NOT_FOUND", "message": "no route"}})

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


@pytest.fixture(autouse=True)
def isolated_home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    home = tmp_path / "dsh-home"
    monkeypatch.setenv("DSH_HOME", str(home))
    monkeypatch.delenv("DSH_INTERNAL_TOKEN", raising=False)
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
            scope=["agent:rw", "session:read"],
            expires_at=1_900_000_000.0,
            saved_at=1_800_000_000.0,
        ),
        force_plaintext=True,
    )


# ───────────────────────── register ─────────────────────────


def test_register_posts_contract_body(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    capsys.readouterr()
    code = main(["agent", "register", "--name", "晨会管家", "--base-url", platform.base_url])
    out = capsys.readouterr().out
    assert code == EXIT_OK
    assert "agt_01J" in out and "晨会管家" in out

    agents_calls = [c for c in platform.calls if c["path"] == "/v1/agents"]
    assert agents_calls, "必须打 §3.1-A3 的 POST /v1/agents"
    body = agents_calls[0]["body"]
    assert body == {"name": "晨会管家", "orgId": "org-a", "description": ""}, "orgId 默认取登录时记住的组织"
    assert agents_calls[0]["authorization"] == "Bearer at-1"


def test_register_org_override_and_description(platform: FakePlatform):
    login(platform.base_url)
    assert main(
        ["agent", "register", "--name", "B管家", "--org", "org-b", "--description", "值班", "--base-url", platform.base_url]
    ) == EXIT_OK
    body = [c for c in platform.calls if c["path"] == "/v1/agents"][0]["body"]
    assert body["orgId"] == "org-b" and body["description"] == "值班"


def test_register_requires_name(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    capsys.readouterr()
    assert main(["agent", "register", "--base-url", platform.base_url]) == EXIT_USAGE
    assert "--name" in capsys.readouterr().err
    assert [c for c in platform.calls if c["path"] == "/v1/agents"] == []


def test_register_requires_login(isolated_home: Path, capsys: pytest.CaptureFixture[str]):
    assert main(["agent", "register", "--name", "x", "--base-url", "http://127.0.0.1:9"]) == EXIT_AUTH
    assert "未登录" in capsys.readouterr().err


def test_register_403_is_auth_error(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    platform.agents_status = 403
    platform.agents_payload = {"error": {"code": "ORG_MISMATCH", "message": "cross org"}}
    capsys.readouterr()
    assert main(["agent", "register", "--name", "x", "--base-url", platform.base_url]) == EXIT_AUTH
    assert "ORG_MISMATCH" in capsys.readouterr().err


# ───────────────────────── trace ─────────────────────────


def test_trace_renders_aggregate(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    capsys.readouterr()
    code = main(
        ["agent", "trace", "s-1", "--internal-token", "internal-1", "--base-url", platform.base_url]
    )
    out = capsys.readouterr().out
    assert code == EXIT_OK
    assert "org-event" in out and "01JEVT" in out and "wk-1" in out, "触发源/事件/唤醒都要露出来"
    assert "completed" in out
    assert "步数：4" in out and "工具调用：1" in out and "8400ms" in out
    for kind in ("思考", "工具", "回复", "状态"):
        assert kind in out
    assert "120ms" in out and "128ms" in out
    call = [c for c in platform.calls if str(c["path"]).endswith("/trace")][0]
    assert call["internal"] == "internal-1"


def test_trace_limit_and_json(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    capsys.readouterr()
    code = main(
        [
            "agent",
            "trace",
            "s-1",
            "--internal-token",
            "internal-1",
            "--base-url",
            platform.base_url,
            "--limit",
            "2",
            "--json",
        ]
    )
    out = capsys.readouterr().out
    assert code == EXIT_OK
    assert json.loads(out)["totals"]["steps"] == 4
    call = [c for c in platform.calls if str(c["path"]).split("?")[0].endswith("/trace")][0]
    assert "limit=2" in str(call["path"])


def test_trace_degraded_note(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    platform.trace_payload = {**TRACE, "trigger": None, "degraded": "wake_log 查询超时"}
    capsys.readouterr()
    assert main(["agent", "trace", "s-1", "--internal-token", "i", "--base-url", platform.base_url]) == EXIT_OK
    captured = capsys.readouterr()
    assert "未知（未挂 enricher）" in captured.out
    assert "降级" in captured.err


def test_trace_404_is_remote_missing(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    platform.trace_status = 404
    platform.trace_payload = {"error": {"code": "SESSION_NOT_FOUND", "message": "gone"}}
    capsys.readouterr()
    code = main(["agent", "trace", "s-404", "--internal-token", "i", "--base-url", platform.base_url])
    assert code == EXIT_REMOTE_MISSING
    assert "SESSION_NOT_FOUND" in capsys.readouterr().err


def test_trace_without_credentials(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    capsys.readouterr()
    assert main(["agent", "trace", "s-1", "--base-url", platform.base_url]) == EXIT_USAGE
    assert "没有可用凭据" in capsys.readouterr().err
    assert platform.calls == []


def test_trace_with_platform_token(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    capsys.readouterr()
    assert main(["agent", "trace", "s-1", "--base-url", platform.base_url]) == EXIT_OK
    paths = [str(c["path"]) for c in platform.calls]
    assert any(p.startswith("/v1/auth/exchange") for p in paths), "平台令牌要先换"
    trace_call = [c for c in platform.calls if str(c["path"]).endswith("/trace")][0]
    assert trace_call["authorization"] == "Bearer at-1"


# ───────────────────────── log ─────────────────────────


def test_log_prints_raw_events(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    capsys.readouterr()
    code = main(["agent", "log", "s-1", "--internal-token", "i", "--base-url", platform.base_url])
    out = capsys.readouterr().out
    assert code == EXIT_OK
    assert "RUN_STARTED" in out and "STEP_STARTED" in out and "TEXT_MESSAGE_CONTENT" in out
    assert "你好" in out
    assert "共 3 条" in out and "hasMore=False" in out


def test_log_passes_limit_and_after(platform: FakePlatform):
    main(["agent", "log", "s-1", "--internal-token", "i", "--base-url", platform.base_url, "--limit", "5", "--after", "2"])
    call = [c for c in platform.calls if str(c["path"]).split("?")[0].endswith("/agui/events")][0]
    assert "limit=5" in str(call["path"]) and "afterSequence=2" in str(call["path"])


def test_log_json_is_raw_payload(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    capsys.readouterr()
    assert main(
        ["agent", "log", "s-1", "--internal-token", "i", "--base-url", platform.base_url, "--json"]
    ) == EXIT_OK
    assert json.loads(capsys.readouterr().out)["cursor"] == 3


def test_missing_sid_is_usage_error(capsys: pytest.CaptureFixture[str]):
    assert main(["agent", "trace"]) == EXIT_USAGE
    assert "缺少会话 ID" in capsys.readouterr().err
