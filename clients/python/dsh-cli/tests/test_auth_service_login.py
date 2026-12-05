"""`dsh login --client-id/--client-secret`：服务凭据直登（B30-I17）。

真 HTTP、真信封——验的是"打的是 `/v1/auth/token`、body 里有 clientId/clientSecret/scope、
没有门户 Bearer、落盘的凭据 portal_token 为空且 access_token 可用于后续平台请求"。
"""

from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

from dsh_cli.__main__ import main
from dsh_cli.auth import EXIT_AUTH, EXIT_OK, EXIT_USAGE


class FakeTokenEndpoint:
    """最小 `POST /v1/auth/token`：记录请求体，按 `mode` 回不同响应。"""

    def __init__(self) -> None:
        self.requests: list[dict[str, object]] = []
        self.mode = "ok"  # ok | unauthorized | scope_mismatch | no_token
        endpoint = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args: object) -> None:  # 静音
                pass

            def _reply(self, status: int, payload: dict) -> None:
                body = json.dumps(payload).encode()
                self.send_response(status)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_POST(self) -> None:  # noqa: N802 - http.server 的约定
                length = int(self.headers.get("content-length") or 0)
                raw = self.rfile.read(length) if length else b""
                try:
                    parsed = json.loads(raw.decode("utf-8")) if raw else {}
                except ValueError:
                    parsed = {}
                endpoint.requests.append(
                    {
                        "path": self.path,
                        "authorization": self.headers.get("authorization"),
                        "body": parsed,
                    }
                )
                if endpoint.mode == "unauthorized":
                    return self._reply(401, {"error": {"code": "UNAUTHORIZED", "message": "bad client"}})
                if endpoint.mode == "scope_mismatch":
                    return self._reply(
                        403,
                        {"error": {"code": "TOKEN_SCOPE_MISMATCH", "message": "scope 越界"}},
                    )
                if endpoint.mode == "no_token":
                    return self._reply(200, {"tokenType": "Bearer", "expiresIn": 1800})
                return self._reply(
                    200,
                    {
                        "accessToken": "svc-at-1",
                        "tokenType": "Bearer",
                        "expiresIn": 1800,
                        "orgId": "org-a",
                        "roles": [],
                        "scope": parsed.get("scope") or [],
                    },
                )

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()

    def __enter__(self) -> "FakeTokenEndpoint":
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
def isolated_home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    home = tmp_path / "dsh-home"
    monkeypatch.setenv("DSH_HOME", str(home))
    for name in ("DSH_PORTAL_TOKEN", "DSH_ORG", "DSH_CLIENT_ID", "DSH_CLIENT_SECRET", "DSH_SCOPE"):
        monkeypatch.delenv(name, raising=False)
    return home


@pytest.fixture
def endpoint():
    with FakeTokenEndpoint() as fake:
        yield fake


def test_service_login_hits_token_endpoint_and_saves_token(
    endpoint: FakeTokenEndpoint, isolated_home: Path, capsys: pytest.CaptureFixture[str]
):
    code = main(
        [
            "login",
            "--base-url",
            endpoint.base_url,
            "--client-id",
            "svc-e2e",
            "--client-secret",
            "s3cret",
            "--scope",
            "agent:rw,preset:rw",
        ]
    )
    captured = capsys.readouterr()
    assert code == EXIT_OK, captured.err

    request = endpoint.requests[0]
    assert request["path"] == "/v1/auth/token", "服务凭据登录打 §3.1-A2，不是 exchange"
    assert request["authorization"] is None, "服务凭据走 body，不带门户 Bearer"
    assert request["body"] == {
        "clientId": "svc-e2e",
        "clientSecret": "s3cret",
        "scope": ["agent:rw", "preset:rw"],
    }
    assert "s3cret" not in captured.out and "s3cret" not in captured.err, "secret 不得回显"

    import dsh_cli.credentials as credentials

    saved = credentials.load()
    assert saved is not None
    assert saved.portal_token is None, "服务凭据登录没有门户令牌"
    assert saved.access_token == "svc-at-1"
    assert saved.org_id == "org-a"
    assert saved.scope == ["agent:rw", "preset:rw"]
    assert saved.expires_at > 0


def test_service_login_without_scope_sends_no_scope(endpoint: FakeTokenEndpoint, capsys: pytest.CaptureFixture[str]):
    code = main(
        ["login", "--base-url", endpoint.base_url, "--client-id", "svc-e2e", "--client-secret", "s3cret"]
    )
    assert code == EXIT_OK, capsys.readouterr().err
    assert "scope" not in endpoint.requests[0]["body"], "不要范围就别传 scope（空数组会被 400）"


def test_service_login_bad_secret_is_auth_error(endpoint: FakeTokenEndpoint, capsys: pytest.CaptureFixture[str]):
    endpoint.mode = "unauthorized"
    code = main(["login", "--base-url", endpoint.base_url, "--client-id", "svc-e2e", "--client-secret", "x"])
    captured = capsys.readouterr()
    assert code == EXIT_AUTH
    assert "服务凭据无效" in captured.err


def test_service_login_scope_mismatch_explains_whitelist(endpoint: FakeTokenEndpoint, capsys: pytest.CaptureFixture[str]):
    endpoint.mode = "scope_mismatch"
    code = main(
        ["login", "--base-url", endpoint.base_url, "--client-id", "svc-e2e", "--client-secret", "x", "--scope", "org:write"]
    )
    captured = capsys.readouterr()
    assert code == EXIT_AUTH
    assert "白名单" in captured.err and "CLIENTSCOPES" in captured.err


def test_service_login_missing_secret_is_usage_error(
    endpoint: FakeTokenEndpoint, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
):
    monkeypatch.setattr("sys.stdin.isatty", lambda: False, raising=False)
    code = main(["login", "--base-url", endpoint.base_url, "--client-id", "svc-e2e"])
    assert code == EXIT_USAGE
    assert endpoint.requests == [], "缺 secret 不该打网络"
