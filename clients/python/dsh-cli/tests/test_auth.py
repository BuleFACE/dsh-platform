"""`dsh login` / `whoami` / `logout` 的行为验收（B29-I53）。

起一个真的 `ThreadingHTTPServer` 当平台侧，走真 HTTP、真 cookie、真信封解析——
不 mock `DshClient`，否则"login 到底打了哪个端点、带了什么 header/query"就验不到了。
"""

from __future__ import annotations

import base64
import json
import os
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

from dsh_cli.__main__ import EXIT_UNAVAILABLE, EXIT_USAGE, main
from dsh_cli.auth import EXIT_AUTH, EXIT_OK


class FakePlatform:
    """最小 exchange 端点：记录每次请求，按 `mode` 回不同响应。"""

    def __init__(self) -> None:
        self.requests: list[dict[str, object]] = []
        self.mode = "ok"  # ok | unauthorized | org_mismatch | ambiguous | no_token | rotate
        self.counter = 0
        platform = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args: object) -> None:  # 静音
                pass

            def _reply(self, status: int, payload: dict | None, headers: dict[str, str] | None = None) -> None:
                body = b"" if payload is None else json.dumps(payload).encode()
                self.send_response(status)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(body)))
                for key, value in (headers or {}).items():
                    self.send_header(key, value)
                self.end_headers()
                self.wfile.write(body)

            def do_POST(self) -> None:  # noqa: N802 - http.server 的约定
                length = int(self.headers.get("content-length") or 0)
                if length:
                    self.rfile.read(length)
                platform.requests.append(
                    {
                        "path": self.path,
                        "method": "POST",
                        "authorization": self.headers.get("authorization"),
                        "has_cookie": bool(self.headers.get("cookie")),
                    }
                )
                mode = platform.mode
                if mode == "unauthorized":
                    return self._reply(401, {"error": {"code": "UNAUTHORIZED", "message": "portal token invalid"}})
                if mode == "org_mismatch":
                    return self._reply(403, {"error": {"code": "ORG_MISMATCH", "message": "not a member"}})
                if mode == "ambiguous":
                    if "org=" not in self.path:
                        return self._reply(
                            409,
                            {"error": {"code": "ORG_AMBIGUOUS", "message": "multiple orgs"}},
                        )
                if mode == "no_token":
                    return self._reply(200, {"tokenType": "Bearer", "expiresIn": 3600})
                platform.counter += 1
                headers = {}
                if mode == "rotate":
                    headers["x-dsh-portal-token"] = f"portal-{platform.counter + 1}"
                    payload_token = f"portal-{platform.counter + 1}"
                else:
                    payload_token = None
                body = {
                    "accessToken": f"at-{platform.counter}",
                    "tokenType": "Bearer",
                    "expiresIn": 3600,
                    "orgId": "org-a",
                    "roles": ["owner"],
                    "scope": ["session:read", "agent:rw"],
                }
                if payload_token:
                    body["portalToken"] = payload_token
                self._reply(200, body, headers)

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
    monkeypatch.delenv("DSH_PORTAL_TOKEN", raising=False)
    monkeypatch.delenv("DSH_ORG", raising=False)
    return home


@pytest.fixture
def platform():
    with FakePlatform() as fake:
        yield fake


def read_credentials(home: Path, monkeypatch: pytest.MonkeyPatch) -> dict:
    """读回落盘的凭据（DPAPI 模式下解不出来，这里强制明文以可断言）。"""
    import dsh_cli.credentials as credentials

    loaded = credentials.load()
    assert loaded is not None
    raw = (home / "credentials.json").read_text(encoding="utf-8")
    return {"creds": loaded, "raw": raw}


def test_login_saves_credentials(platform: FakePlatform, isolated_home: Path, capsys: pytest.CaptureFixture[str]):
    code = main(["login", "--base-url", platform.base_url, "--portal-token", "portal-1"])
    captured = capsys.readouterr()
    assert code == EXIT_OK, captured.err

    assert "已登录" in captured.out and "org-a" in captured.out and "owner" in captured.out
    assert "令牌过期" in captured.out

    request = platform.requests[0]
    assert request["path"] == "/v1/auth/exchange", "login 必须打契约 §3.1-A1 的端点，且不带 body 之外的参数"
    assert request["authorization"] == "Bearer portal-1"

    info = read_credentials(isolated_home, pytest.MonkeyPatch())
    creds = info["creds"]
    assert creds.base_url == platform.base_url
    assert creds.org_id == "org-a"
    assert creds.roles == ["owner"]
    assert creds.scope == ["session:read", "agent:rw"]
    assert creds.access_token.startswith("at-")
    assert creds.expires_at > 0


def test_login_expired_portal_token_is_auth_error(
    platform: FakePlatform, capsys: pytest.CaptureFixture[str]
):
    platform.mode = "unauthorized"
    code = main(["login", "--base-url", platform.base_url, "--portal-token", "stale"])
    captured = capsys.readouterr()
    assert code == EXIT_AUTH
    assert "门户令牌无效或已过期" in captured.err
    assert "UNAUTHORIZED" not in captured.out, "错误进 stderr，不污染 stdout"


def test_login_org_mismatch(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    platform.mode = "org_mismatch"
    code = main(["login", "--base-url", platform.base_url, "--portal-token", "p1"])
    assert code == EXIT_AUTH
    assert "members" in capsys.readouterr().err


def test_login_ambiguous_then_org_pins_it(
    platform: FakePlatform, isolated_home: Path, capsys: pytest.CaptureFixture[str]
):
    platform.mode = "ambiguous"

    assert main(["login", "--base-url", platform.base_url, "--portal-token", "p1"]) == EXIT_AUTH
    assert "--org" in capsys.readouterr().err

    code = main(["login", "--base-url", platform.base_url, "--portal-token", "p1", "--org", "org-a"])
    assert code == EXIT_OK, capsys.readouterr().err
    assert "org=org-a" in platform.requests[-1]["path"]


def test_login_without_base_url_is_usage_error(capsys: pytest.CaptureFixture[str]):
    assert main(["login", "--portal-token", "p1"]) == EXIT_USAGE
    assert "平台地址" in capsys.readouterr().err


def test_login_without_portal_token_is_usage_error(
    platform: FakePlatform, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
):
    monkeypatch.setattr("sys.stdin.isatty", lambda: False, raising=False)
    assert main(["login", "--base-url", platform.base_url]) == EXIT_USAGE
    assert "门户令牌" in capsys.readouterr().err
    assert platform.requests == [], "没令牌就不该打网络"


def test_login_reads_env_var(platform: FakePlatform, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("DSH_PORTAL_TOKEN", "portal-env")
    assert main(["login", "--base-url", platform.base_url]) == EXIT_OK
    assert platform.requests[0]["authorization"] == "Bearer portal-env"


def test_login_prompts_when_tty(
    platform: FakePlatform, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
):
    monkeypatch.setattr("sys.stdin.isatty", lambda: True, raising=False)
    monkeypatch.setattr("getpass.getpass", lambda prompt="": "portal-typed")
    assert main(["login", "--base-url", platform.base_url]) == EXIT_OK
    assert platform.requests[0]["authorization"] == "Bearer portal-typed"


def test_login_rotated_portal_token_is_persisted(
    platform: FakePlatform, isolated_home: Path
):
    platform.mode = "rotate"
    assert main(["login", "--base-url", platform.base_url, "--portal-token", "portal-1"]) == EXIT_OK
    creds = read_credentials(isolated_home, pytest.MonkeyPatch())["creds"]
    assert creds.portal_token == "portal-2", "轮换回来的门户令牌必须落盘，否则下次就是死会话"


def test_login_rejects_body_without_access_token(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    platform.mode = "no_token"
    assert main(["login", "--base-url", platform.base_url, "--portal-token", "p1"]) == EXIT_AUTH
    assert "accessToken" in capsys.readouterr().err


def test_login_network_failure(monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]):
    # 127.0.0.1:9 一般无人监听
    code = main(["login", "--base-url", "http://127.0.0.1:9", "--portal-token", "p1", "--timeout", "2"])
    assert code == EXIT_AUTH
    assert "连不上平台" in capsys.readouterr().err


def test_whoami_without_credentials(isolated_home: Path, capsys: pytest.CaptureFixture[str]):
    assert main(["whoami"]) == EXIT_AUTH
    err = capsys.readouterr().err
    assert "未登录" in err and "dsh login" in err


def test_whoami_prints_org_role_and_expiry(
    platform: FakePlatform, capsys: pytest.CaptureFixture[str]
):
    main(["login", "--base-url", platform.base_url, "--portal-token", "p1"])
    capsys.readouterr()
    assert main(["whoami"]) == EXIT_OK
    out = capsys.readouterr().out
    assert "org-a" in out
    assert "owner" in out
    assert "令牌过期：" in out and "还剩" in out
    assert "session:read agent:rw" in out


def test_whoami_refresh_reissues_token(
    platform: FakePlatform, isolated_home: Path, capsys: pytest.CaptureFixture[str]
):
    main(["login", "--base-url", platform.base_url, "--portal-token", "p1"])
    before = read_credentials(isolated_home, pytest.MonkeyPatch())["creds"]
    capsys.readouterr()

    assert main(["whoami", "--refresh"]) == EXIT_OK
    after = read_credentials(isolated_home, pytest.MonkeyPatch())["creds"]
    assert after.access_token != before.access_token, "续期就是再换一次（契约 §2.2 无 refresh token）"
    assert platform.requests[-1]["path"].startswith("/v1/auth/exchange")
    assert "org=org-a" in platform.requests[-1]["path"], "续期要带 org，多组织才不会 409"


def test_whoami_expired_token_hints_refresh(
    platform: FakePlatform, isolated_home: Path, capsys: pytest.CaptureFixture[str]
):
    import dsh_cli.credentials as credentials

    main(["login", "--base-url", platform.base_url, "--portal-token", "p1"])
    creds = credentials.load()
    creds.expires_at = 1.0  # 1970 年，必然过期
    credentials.save(creds, force_plaintext=True)
    capsys.readouterr()

    assert main(["whoami"]) == EXIT_OK
    captured = capsys.readouterr()
    assert "已过期" in captured.out
    assert "--refresh" in captured.err


def test_logout_clears_credentials_and_cookie(
    platform: FakePlatform, isolated_home: Path, capsys: pytest.CaptureFixture[str]
):
    main(["login", "--base-url", platform.base_url, "--portal-token", "p1"])
    cookie = isolated_home / "cookies.txt"
    cookie.parent.mkdir(parents=True, exist_ok=True)
    cookie.write_text("# Netscape HTTP Cookie File\n", encoding="utf-8")
    capsys.readouterr()

    assert main(["logout"]) == EXIT_OK
    assert "已清除" in capsys.readouterr().out
    assert not (isolated_home / "credentials.json").exists()
    assert not cookie.exists()

    assert main(["whoami"]) == EXIT_AUTH
    capsys.readouterr()
    assert main(["logout"]) == EXIT_OK, "重复 logout 也要成功（幂等）"
    assert "本来就没有凭据" in capsys.readouterr().out


def test_auth_commands_are_registered_not_unavailable():
    """I52 的骨架靠惰性加载；auth.py 落地后这三条不能再报"尚未落地"。"""
    assert EXIT_UNAVAILABLE != EXIT_OK  # 常量自检
    from dsh_cli.__main__ import load_runner

    for command in ("login", "logout", "whoami"):
        assert load_runner(command) is not None
