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
from dsh_cli.agents import EXIT_AUTH, EXIT_OK, EXIT_REMOTE_MISSING, EXIT_USAGE, template_manifest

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
        # B30-I07：服务账号详情 / 列表 / 带 manifest 的预设
        self.agent_status = 200
        self.agent_detail: dict = {
            "agentId": "agt_01J",
            "name": "晨会管家",
            "orgId": "org-a",
            "responsibleId": "u-1",
            "presetId": "ps_01J",
            "status": "active",
            "createdAt": "2026-12-04T09:30:00.000Z",
        }
        self.agents_page: dict = {"items": [self.agent_detail], "nextCursor": None, "hasMore": False}
        self.preset_with_manifest: dict = {
            "presetId": "ps_01J",
            "name": "晨会管家 预设",
            "orgId": "org-a",
            "version": 1,
            "status": "draft",
            "digest": "sha256:abcdef1234567890",
            "manifest": {
                "systemPrompt": "你是组织记忆管家：先检索已有记忆，再结合当前问题作答。",
                "model": "default",
                "plugins": [
                    {"name": "org-memory", "package": "@dsh/plugin-memory", "config": {"store": "${MEMORY_STORE}"}}
                ],
            },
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
                        "internal": self.headers.get("x-internal-token"),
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
                if self.path == "/v1/presets":
                    return self._json(201, fake.preset_with_manifest)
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
                if path == "/v1/agents":
                    return self._json(200, fake.agents_page)
                if path.startswith("/v1/agents/"):
                    return self._json(fake.agent_status, fake.agent_detail)
                if path.startswith("/v1/presets/"):
                    return self._json(200, fake.preset_with_manifest)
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


def test_create_404_preset_not_found_is_remote_missing(
    platform: FakePlatform, capsys: pytest.CaptureFixture[str]
):
    """B30-I19：绑定不存在的预设 → 404 PRESET_NOT_FOUND，退出码 6（与 GET /v1/presets/:id 同口径）。"""
    login(platform.base_url)
    platform.agents_status = 404
    platform.agents_payload = {
        "error": {"code": "PRESET_NOT_FOUND", "message": "预设不存在（ps-missing）", "details": {"presetId": "ps-missing"}}
    }
    capsys.readouterr()
    code = main(
        [
            "agent",
            "create",
            "--name",
            "值班管家",
            "--org",
            "org-a",
            "--preset",
            "ps-missing",
            "--base-url",
            platform.base_url,
        ]
    )
    assert code == EXIT_REMOTE_MISSING
    err = capsys.readouterr().err
    assert "PRESET_NOT_FOUND" in err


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


# ───────────────────────── create / ls / show（B30-I07） ─────────────────────────


def test_create_posts_body_with_responsible_and_preset(
    platform: FakePlatform, capsys: pytest.CaptureFixture[str]
):
    login(platform.base_url)
    capsys.readouterr()
    code = main(
        [
            "agent",
            "create",
            "--name",
            "值班管家",
            "--org",
            "org-a",
            "--responsible",
            "u-9",
            "--preset",
            "ps-1",
            "--base-url",
            platform.base_url,
        ]
    )
    out = capsys.readouterr().out
    assert code == EXIT_OK
    assert "agt_01J" in out and "ps-1" in out

    agent_calls = [c for c in platform.calls if c["path"] == "/v1/agents"]
    assert agent_calls, "create 必须打 §3.1-A3 的 POST /v1/agents"
    body = agent_calls[0]["body"]
    assert body["name"] == "值班管家" and body["orgId"] == "org-a"
    assert body["responsibleId"] == "u-9" and body["presetId"] == "ps-1"
    assert agent_calls[0]["authorization"] == "Bearer at-1"


def test_create_from_template_posts_draft_then_binds_agent(
    platform: FakePlatform, capsys: pytest.CaptureFixture[str]
):
    login(platform.base_url)
    capsys.readouterr()
    code = main(
        [
            "agent",
            "create",
            "--name",
            "记忆管家",
            "--org",
            "org-a",
            "--from",
            "tool-assisted",
            "--base-url",
            platform.base_url,
        ]
    )
    assert code == EXIT_OK

    preset_calls = [c for c in platform.calls if c["path"] == "/v1/presets"]
    assert preset_calls, "--from 必须先按模板落一份预设草稿（原 agent init）"
    draft_body = preset_calls[0]["body"]
    assert draft_body["orgId"] == "org-a"
    manifest = draft_body["manifest"]
    assert manifest["plugins"][0]["name"] == "org-memory"
    assert manifest["plugins"][0]["package"] == "@dsh/plugin-memory"

    agent_body = [c for c in platform.calls if c["path"] == "/v1/agents"][0]["body"]
    assert agent_body["presetId"] == "ps_01J"


def test_create_unknown_template_is_usage_error(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    capsys.readouterr()
    code = main(
        ["agent", "create", "--name", "x", "--from", "no-such-template", "--base-url", platform.base_url]
    )
    assert code == EXIT_USAGE
    assert "未知模板" in capsys.readouterr().err
    assert [c for c in platform.calls if c["path"] == "/v1/agents"] == []


def test_create_from_and_preset_are_exclusive(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    code = main(
        [
            "agent",
            "create",
            "--name",
            "x",
            "--from",
            "workspace",
            "--preset",
            "ps-1",
            "--base-url",
            platform.base_url,
        ]
    )
    assert code == EXIT_USAGE
    assert "二选一" in capsys.readouterr().err
    assert [c for c in platform.calls if c["path"] == "/v1/agents"] == []


def test_create_requires_name(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    capsys.readouterr()
    assert main(["agent", "create", "--base-url", platform.base_url]) == EXIT_USAGE
    assert "--name" in capsys.readouterr().err


def test_create_secret_is_printed_only_once(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    platform.agents_payload = {**platform.agents_payload, "secret": "sec-once-0001"}
    capsys.readouterr()
    code = main(["agent", "create", "--name", "值班管家", "--base-url", platform.base_url])
    captured = capsys.readouterr()
    assert code == EXIT_OK
    assert captured.out.count("sec-once-0001") == 1, "secret 只在创建这一刻出现一次"
    assert captured.err.count("sec-once-0001") == 0


def test_ls_lists_agents(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    capsys.readouterr()
    code = main(["agent", "ls", "--org", "org-a", "--base-url", platform.base_url])
    out = capsys.readouterr().out
    assert code == EXIT_OK
    assert "agt_01J" in out and "晨会管家" in out
    list_call = [c for c in platform.calls if str(c["path"]).split("?")[0] == "/v1/agents"][0]
    assert "orgId=org-a" in str(list_call["path"])


def test_show_echoes_preset_plugins(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    capsys.readouterr()
    code = main(["agent", "show", "agt_01J", "--base-url", platform.base_url])
    out = capsys.readouterr().out
    assert code == EXIT_OK
    assert "org-memory" in out and "@dsh/plugin-memory" in out
    preset_call = [c for c in platform.calls if str(c["path"]).split("?")[0].startswith("/v1/presets/")]
    assert preset_call, "show 必须顺带取回绑定预设的 manifest"


def test_show_never_prints_secret(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    platform.agent_detail = {**platform.agent_detail, "secret": "sec-detail-9"}
    code = main(["agent", "show", "agt_01J", "--json", "--base-url", platform.base_url])
    captured = capsys.readouterr()
    assert code == EXIT_OK
    assert "sec-detail-9" not in captured.out
    body = json.loads(captured.out)
    assert "secret" not in body


def test_show_404_is_remote_missing(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    platform.agent_status = 404
    platform.agent_detail = {"error": {"code": "AGENT_NOT_FOUND", "message": "gone"}}
    code = main(["agent", "show", "agt-404", "--base-url", platform.base_url])
    assert code == EXIT_REMOTE_MISSING


def test_builtin_templates_have_plugin_entry_and_no_plaintext_secret():
    manifest = template_manifest("tool-assisted")
    assert manifest["plugins"], "至少一个内置模板带非空 plugins[]"
    plugin = manifest["plugins"][0]
    assert plugin["name"] and plugin["package"]
    serialized = json.dumps(manifest, ensure_ascii=False)
    assert "apiKey" not in serialized and "password" not in serialized
    assert "${MEMORY_STORE}" in serialized, "config 只允许变量名引用"


# ───────────────────────── 内部令牌兜底（B30-I23） ─────────────────────────


def save_expired(base_url: str) -> None:
    """落一枚已过期、且没有门户令牌的服务凭据（模拟平台令牌过期、无可换新的本地态）。"""
    credentials.save(
        credentials.Credentials(
            base_url=base_url,
            portal_token=None,
            access_token="at-old",
            org_id="org-a",
            roles=[],
            scope=["agent:rw"],
            expires_at=1_000_000_000.0,
            saved_at=900_000_000.0,
        ),
        force_plaintext=True,
    )


def test_create_internal_token_when_no_credentials(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    """无本地凭据：给内部令牌即走内部路（x-internal-token），不要求平台令牌、不换令牌。"""
    capsys.readouterr()
    code = main(
        [
            "agent", "create", "--name", "值班管家", "--org", "org-a", "--preset", "ps-1",
            "--internal-token", "internal-1", "--base-url", platform.base_url,
        ]
    )
    assert code == EXIT_OK
    agent_calls = [c for c in platform.calls if c["path"] == "/v1/agents"]
    assert agent_calls, "内部路也必须打出 POST /v1/agents"
    call = agent_calls[0]
    assert call["internal"] == "internal-1"
    assert call["authorization"] is None, "内部路不带平台 Bearer"
    assert not any(c["path"].startswith("/v1/auth/exchange") for c in platform.calls), "内部路不触发换令牌"


def test_create_expired_credentials_fall_back_to_internal(
    platform: FakePlatform, capsys: pytest.CaptureFixture[str]
):
    """凭据已过期 + 内部令牌：走内部兜底，不抛 DshAuthError。"""
    save_expired(platform.base_url)
    capsys.readouterr()
    code = main(
        [
            "agent", "create", "--name", "值班管家", "--org", "org-a", "--preset", "ps-1",
            "--internal-token", "internal-2", "--base-url", platform.base_url,
        ]
    )
    assert code == EXIT_OK
    agent_calls = [c for c in platform.calls if c["path"] == "/v1/agents"]
    assert agent_calls
    assert agent_calls[0]["internal"] == "internal-2"
    assert agent_calls[0]["authorization"] is None


def test_create_expired_without_internal_is_auth_error_not_traceback(
    platform: FakePlatform, capsys: pytest.CaptureFixture[str]
):
    """凭据过期且无内部令牌兜底：转退出码 4（DshAuthError 被命令层收口），不炸栈。"""
    save_expired(platform.base_url)
    capsys.readouterr()
    code = main(
        ["agent", "create", "--name", "值班管家", "--org", "org-a", "--preset", "ps-1",
         "--base-url", platform.base_url]
    )
    assert code == EXIT_AUTH
    err = capsys.readouterr().err
    assert "Traceback" not in err, "鉴权失败不得把栈抛给用户"
    assert platform.calls == [], "无可换新凭据时不应把请求打出去"


def test_show_internal_token_when_no_credentials(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    capsys.readouterr()
    code = main(
        ["agent", "show", "agt_01J", "--internal-token", "internal-1", "--base-url", platform.base_url]
    )
    assert code == EXIT_OK
    detail_call = [c for c in platform.calls if str(c["path"]).split("?")[0].startswith("/v1/agents/")][0]
    assert detail_call["internal"] == "internal-1"
    assert detail_call["authorization"] is None

