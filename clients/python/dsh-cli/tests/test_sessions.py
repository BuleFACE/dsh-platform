"""`dsh session ls/resume/close` 的行为验收（B29-I55）。

起真 `ThreadingHTTPServer` 扮演 C1/C2 两个端点：`GET /v1/sessions/:sid/bind`、
`DELETE /internal/sessions/:sid`。本地登记表用 `$DSH_HOME` 隔离到 tmp。
"""

from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

from dsh_cli.__main__ import all_commands, main
from dsh_cli.sessions import (
    EXIT_AUTH,
    EXIT_OK,
    EXIT_REMOTE_MISSING,
    EXIT_USAGE,
    clear,
    current_sid,
    forget,
    load_store,
    remember,
    store_path,
)


class FakeSessions:
    """C1/C2 最小面：只认 `X-Internal-Token`。"""

    def __init__(self) -> None:
        self.calls: list[dict[str, object]] = []
        self.alive: set[str] = {"s-1", "s-2"}
        self.token = "internal-1"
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

            def _authorized(self) -> bool:
                return (self.headers.get("x-internal-token") or "") == fake.token

            def do_GET(self) -> None:  # noqa: N802
                fake.calls.append({"method": "GET", "path": self.path})
                if not self._authorized():
                    return self._json(401, {"error": {"code": "UNAUTHORIZED", "message": "no token"}})
                parts = self.path.split("?")[0].strip("/").split("/")
                if len(parts) == 4 and parts[0] == "v1" and parts[1] == "sessions" and parts[3] == "bind":
                    sid = parts[2]
                    if sid not in fake.alive:
                        return self._json(404, {"error": {"code": "SESSION_NOT_FOUND", "message": "gone"}})
                    return self._json(
                        200,
                        {
                            "sessionId": sid,
                            "orgId": "org-a",
                            "principal": "butler:org-a",
                            "patchGeneration": 3,
                            "boundAt": "2026-12-04T12:00:00.000Z",
                            "plugins": [],
                        },
                    )
                return self._json(404, {"error": {"code": "NOT_FOUND", "message": "no route"}})

            def do_DELETE(self) -> None:  # noqa: N802
                fake.calls.append({"method": "DELETE", "path": self.path})
                if not self._authorized():
                    return self._json(401, {"error": {"code": "UNAUTHORIZED", "message": "no token"}})
                parts = self.path.split("?")[0].strip("/").split("/")
                if len(parts) == 3 and parts[0] == "internal" and parts[1] == "sessions":
                    fake.alive.discard(parts[2])
                self.send_response(204)
                self.end_headers()

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)

    def __enter__(self) -> "FakeSessions":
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
    monkeypatch.delenv("DSH_BASE_URL", raising=False)
    return home


@pytest.fixture
def remote():
    with FakeSessions() as fake:
        yield fake


# ───────────────────────── 本地登记表 ─────────────────────────


def test_store_roundtrip(isolated_home: Path):
    assert load_store()["items"] == []
    remember("s-1", orgId="org-a", principal="u-1", boundAt="2026-12-04T12:00:00Z")
    remember("s-2")
    store = load_store()
    assert [item["sid"] for item in store["items"]] == ["s-1", "s-2"]
    assert store["current"] == "s-2"
    assert current_sid() == "s-2"

    # 同一个 sid 再记一次是"更新"而不是新增
    remember("s-1", principal="butler:org-a")
    items = load_store()["items"]
    assert len(items) == 2
    assert next(i for i in items if i["sid"] == "s-1")["principal"] == "butler:org-a"
    assert current_sid() == "s-1"

    assert forget("s-1") is True
    assert forget("s-1") is False
    assert current_sid() == "s-2", "删掉当前会话要退到还剩下的那条"

    store_path().write_text("{not json", encoding="utf-8")
    assert load_store()["items"] == [], "坏文件当空表，CLI 不该因此打不开"


def test_clear_returns_count(isolated_home: Path):
    remember("s-1")
    remember("s-2")
    assert clear() == 2
    assert load_store()["items"] == []


# ───────────────────────── 注册 ─────────────────────────


def test_session_is_self_registered():
    commands = all_commands()
    assert "session" in commands
    assert commands["session"][0] == "sessions"
    assert commands["session"][1] == "run_session"
    # 内置四条没被顶掉
    for builtin in ("login", "logout", "whoami", "chat"):
        assert builtin in commands


# ───────────────────────── ls ─────────────────────────


def test_ls_empty_is_friendly(capsys: pytest.CaptureFixture[str]):
    assert main(["session", "ls"]) == EXIT_OK
    assert "本地没有记过会话" in capsys.readouterr().out


def test_ls_prints_current_marker(remote: FakeSessions, capsys: pytest.CaptureFixture[str]):
    remember("s-1", orgId="org-a", principal="butler:org-a", boundAt="2026-12-04T12:00:00Z")
    remember("s-2")
    capsys.readouterr()
    assert main(["session", "ls"]) == EXIT_OK
    out = capsys.readouterr().out
    assert "*" in out and "s-2" in out and "butler:org-a" in out
    assert "共 2 条" in out


def test_ls_online_marks_ok_and_missing(remote: FakeSessions, capsys: pytest.CaptureFixture[str]):
    remember("s-1")
    remember("s-9")  # 远端没有
    capsys.readouterr()
    code = main(["session", "ls", "--online", "--internal-token", remote.token, "--base-url", remote.base_url])
    out = capsys.readouterr().out
    assert code == EXIT_OK
    assert "ok" in out
    assert "404 SESSION_NOT_FOUND" in out
    assert remote.calls[0]["path"] == "/v1/sessions/s-1/bind"


def test_ls_online_requires_token(remote: FakeSessions, capsys: pytest.CaptureFixture[str]):
    remember("s-1")
    capsys.readouterr()
    assert main(["session", "ls", "--online", "--base-url", remote.base_url]) == EXIT_USAGE
    assert "--internal-token" in capsys.readouterr().err
    assert remote.calls == [], "没令牌就不该打远端"


# ───────────────────────── resume ─────────────────────────


def test_resume_confirms_remote_and_remembers(remote: FakeSessions, capsys: pytest.CaptureFixture[str]):
    code = main(
        ["session", "resume", "s-1", "--internal-token", remote.token, "--base-url", remote.base_url]
    )
    out = capsys.readouterr().out
    assert code == EXIT_OK
    assert "butler:org-a" in out and "patchGeneration=3" in out
    item = load_store()["items"][0]
    assert item["sid"] == "s-1"
    assert item["orgId"] == "org-a"
    assert item["principal"] == "butler:org-a"
    assert current_sid() == "s-1"


def test_resume_missing_remote_session(remote: FakeSessions, capsys: pytest.CaptureFixture[str]):
    code = main(
        ["session", "resume", "s-404", "--internal-token", remote.token, "--base-url", remote.base_url]
    )
    assert code == EXIT_REMOTE_MISSING
    assert "远端没有这个会话" in capsys.readouterr().err
    assert load_store()["items"] == [], "没确认就别记下来"


def test_resume_bad_token_is_auth_error(remote: FakeSessions, capsys: pytest.CaptureFixture[str]):
    code = main(["session", "resume", "s-1", "--internal-token", "wrong", "--base-url", remote.base_url])
    assert code == EXIT_AUTH
    assert "内部令牌无效" in capsys.readouterr().err


def test_resume_without_token_hints_offline(remote: FakeSessions, capsys: pytest.CaptureFixture[str]):
    assert main(["session", "resume", "s-1", "--base-url", remote.base_url]) == EXIT_USAGE
    assert "--offline" in capsys.readouterr().err


def test_resume_offline_only_touches_local(isolated_home: Path, capsys: pytest.CaptureFixture[str]):
    assert main(["session", "resume", "s-1", "--offline"]) == EXIT_OK
    assert current_sid() == "s-1"
    assert load_store()["items"][0].get("principal") is None


# ───────────────────────── close ─────────────────────────


def test_close_calls_delete_and_forgets(remote: FakeSessions, capsys: pytest.CaptureFixture[str]):
    remember("s-1")
    capsys.readouterr()
    code = main(["session", "close", "s-1", "--internal-token", remote.token, "--base-url", remote.base_url])
    out = capsys.readouterr().out
    assert code == EXIT_OK
    assert "远端已关闭 s-1" in out and "已从本地移除" in out
    assert remote.calls[-1]["path"].startswith("/internal/sessions/s-1")
    assert "reason=cli" in str(remote.calls[-1]["path"])
    assert load_store()["items"] == []
    assert current_sid() is None


def test_close_is_idempotent_locally(remote: FakeSessions, capsys: pytest.CaptureFixture[str]):
    code = main(["session", "close", "s-1", "--internal-token", remote.token, "--base-url", remote.base_url])
    assert code == EXIT_OK
    assert "本地本来就没有" in capsys.readouterr().out, "远端 404/本地没有都算成功"


def test_close_without_token_only_clears_local(isolated_home: Path, capsys: pytest.CaptureFixture[str]):
    remember("s-1")
    capsys.readouterr()
    assert main(["session", "close", "s-1"]) == EXIT_OK
    captured = capsys.readouterr()
    assert "只清本地" in captured.err
    assert load_store()["items"] == []


def test_close_all_clears_everything(remote: FakeSessions, capsys: pytest.CaptureFixture[str]):
    remember("s-1")
    remember("s-2")
    capsys.readouterr()
    code = main(["session", "close", "--all", "--internal-token", remote.token, "--base-url", remote.base_url])
    out = capsys.readouterr().out
    assert code == EXIT_OK
    assert "已清 2 条" in out and "远端关闭 2 条" in out
    assert load_store()["items"] == []


# ───────────────────────── 参数面 ─────────────────────────


def test_missing_sid_is_usage_error(capsys: pytest.CaptureFixture[str]):
    assert main(["session", "resume", "--offline"]) == EXIT_USAGE
    assert "缺少会话 ID" in capsys.readouterr().err


def test_unknown_action_exits_2(capsys: pytest.CaptureFixture[str]):
    with pytest.raises(SystemExit) as exc:
        main(["session", "frobnicate"])
    assert exc.value.code == EXIT_USAGE
