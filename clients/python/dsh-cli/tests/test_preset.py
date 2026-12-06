"""`dsh preset push/ls` + `dsh org config set/show` 的行为验收（B29-I58）。

重点在「契约最容易写歪的那几条」：If-Match 的三种来路（自动 GET / 显式 / `*`）、
409 的 `details.current`、publish 的幂等键、digest 只认服务端。
"""

from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

from dsh_cli import credentials
from dsh_cli.__main__ import all_commands, main
from dsh_cli.preset import EXIT_AUTH, EXIT_CONFLICT, EXIT_OK, EXIT_USAGE

CONFIG_ROW = {
    "orgId": "org-a",
    "name": "战略部",
    "parentOrgId": None,
    "responsibilities": "年度规划",
    "members": [{"uid": "u-1234", "role": "owner"}],
    "subscriptions": ["org.morning"],
    "schedules": ["sch_01J"],
    "updatedAt": "2026-12-04T09:30:00.000Z",
}
PRESET_CREATED = {
    "presetId": "ps_01J",
    "name": "晨会管家",
    "version": 1,
    "status": "draft",
    "digest": "sha256:abcdef1234567890",
    "createdAt": "2026-12-04T09:30:00.000Z",
}
PRESET_PUBLISHED = {
    "presetId": "ps_01J",
    "version": 2,
    "status": "published",
    "digest": "sha256:abcdef1234567890",
    "publishedAt": "2026-12-04T09:31:00.000Z",
}
PRESETS_PAGE1 = {
    "items": [
        {"presetId": "ps_01J", "name": "晨会管家", "version": 2, "status": "published",
         "digest": "sha256:abcdef1234567890", "createdAt": "2026-12-04T09:30:00.000Z"},
    ],
    "nextCursor": "c-2",
    "hasMore": True,
}
PRESETS_PAGE2 = {
    "items": [
        {"presetId": "ps_01K", "name": "值班管家", "version": 1, "status": "draft",
         "digest": "sha256:0011223344556677", "createdAt": "2026-12-04T10:00:00.000Z"},
    ],
    "nextCursor": None,
    "hasMore": False,
}


class FakePlatform:
    def __init__(self) -> None:
        self.calls: list[dict[str, object]] = []
        self.config_row: dict | None = dict(CONFIG_ROW)
        self.config_get_status = 200
        self.presets_empty = False
        self.put_status = 200
        self.put_payload: dict | None = None
        self.publish_status = 200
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
                        "if_match": self.headers.get("if-match"),
                        "idempotency_key": self.headers.get("idempotency-key"),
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
                                            "scope": ["preset:rw", "org:read", "org:write"]})
                if path == "/v1/presets":
                    return self._json(201, PRESET_CREATED)
                if path.endswith("/publish"):
                    if fake.publish_status != 200:
                        return self._json(fake.publish_status, {"error": {
                            "code": "PRESET_STATE_CONFLICT", "message": "already published"}})
                    return self._json(200, PRESET_PUBLISHED)
                return self._json(404, {"error": {"code": "NOT_FOUND", "message": "no route"}})

            def do_GET(self) -> None:  # noqa: N802
                self._record("GET")
                path = self.path.split("?")[0]
                if path == "/v1/orgs/org-a/config":
                    if fake.config_get_status != 200:
                        return self._json(fake.config_get_status, {"error": {
                            "code": "ORG_MISMATCH", "message": "cross org or no row"}})
                    return self._json(200, fake.config_row or {})
                if path == "/v1/presets":
                    if fake.presets_empty:
                        return self._json(200, {"items": [], "nextCursor": None, "hasMore": False})
                    return self._json(200, PRESETS_PAGE2 if "cursor=c-2" in self.path else PRESETS_PAGE1)
                return self._json(404, {"error": {"code": "NOT_FOUND", "message": "no route"}})

            def do_PUT(self) -> None:  # noqa: N802
                self._record("PUT")
                if fake.put_status == 409:
                    return self._json(409, {"error": {"code": "CONFLICT", "message": "配置已被他人修改",
                                                      "details": {"current": "2026-12-04T10:00:00.000Z"}}})
                if fake.put_status == 428:
                    return self._json(428, {"error": {"code": "PRECONDITION_REQUIRED", "message": "缺 If-Match"}})
                payload = fake.put_payload
                if payload is None:
                    payload = {**CONFIG_ROW, "updatedAt": "2026-12-04T10:00:00.000Z"}
                body = json.dumps(payload).encode()
                self.send_response(201 if fake.put_status == 201 else 200)
                self.send_header("content-type", "application/json")
                self.send_header("etag", f'"{payload.get("updatedAt")}"')
                self.send_header("content-length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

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

    def calls_of(self, method: str, path_prefix: str) -> list[dict[str, object]]:
        return [c for c in self.calls if c["method"] == method and str(c["path"]).split("?")[0].startswith(path_prefix)]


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


@pytest.fixture
def manifest_file(tmp_path: Path) -> str:
    path = tmp_path / "manifest.json"
    path.write_text(json.dumps({"agent": {"name": "晨会管家"}, "tools": ["task.create"]}), encoding="utf-8")
    return str(path)


def login(base_url: str, org: str = "org-a") -> None:
    credentials.save(
        credentials.Credentials(
            base_url=base_url,
            portal_token="portal-1",
            access_token="at-0",
            org_id=org,
            roles=["owner"],
            scope=["preset:rw", "org:read", "org:write"],
            expires_at=1_900_000_000.0,
            saved_at=1_800_000_000.0,
        ),
        force_plaintext=True,
    )


def test_command_groups_registered():
    table = all_commands()
    assert "preset" in table and "org" in table


# ───────────────────────── preset push ─────────────────────────


def test_push_body_verbatim(platform: FakePlatform, manifest_file: str, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    capsys.readouterr()
    code = main(["preset", "push", "--name", "晨会管家", "--manifest", manifest_file, "--base-url", platform.base_url])
    out = capsys.readouterr().out
    assert code == EXIT_OK
    assert "ps_01J" in out and "sha256:abcdef1234567890" in out
    body = platform.calls_of("POST", "/v1/presets")[0]["body"]
    assert body == {
        "name": "晨会管家",
        "orgId": "org-a",
        "manifest": {"agent": {"name": "晨会管家"}, "tools": ["task.create"]},
    }, "manifest 必须原样透传（digest 是服务端算的）"


def test_push_then_publish_sends_idempotency_key(
    platform: FakePlatform, manifest_file: str, capsys: pytest.CaptureFixture[str]
):
    login(platform.base_url)
    capsys.readouterr()
    code = main(
        [
            "preset", "push", "--name", "晨会管家", "--manifest", manifest_file,
            "--publish", "--idempotency-key", "demo-pub-1", "--base-url", platform.base_url,
        ]
    )
    out = capsys.readouterr().out
    assert code == EXIT_OK
    assert "已发布" in out and "2026-12-04T09:31:00.000Z" in out
    publish = platform.calls_of("POST", "/v1/presets/")
    assert publish and str(publish[0]["path"]).endswith("/v1/presets/ps_01J/publish")
    assert publish[0]["idempotency_key"] == "demo-pub-1"
    assert publish[0]["body"] is None, "publish 无 body"


def test_publish_conflict_is_exit_7(platform: FakePlatform, manifest_file: str, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    platform.publish_status = 409
    capsys.readouterr()
    code = main(
        ["preset", "push", "--name", "x", "--manifest", manifest_file, "--publish", "--base-url", platform.base_url]
    )
    captured = capsys.readouterr()
    assert code == EXIT_CONFLICT
    assert "PRESET_STATE_CONFLICT" in captured.err
    assert "已经是 published" in captured.err


def test_push_dry_run_sends_nothing(platform: FakePlatform, manifest_file: str, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    capsys.readouterr()
    assert main(
        ["preset", "push", "--name", "晨会管家", "--manifest", manifest_file, "--dry-run", "--base-url", platform.base_url]
    ) == EXIT_OK
    assert json.loads(capsys.readouterr().out.split("\n（--dry-run")[0])["name"] == "晨会管家"
    assert platform.calls == []


def test_push_rejects_bad_inputs(platform: FakePlatform, tmp_path: Path, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    capsys.readouterr()
    long_name = "名" * 65
    assert main(["preset", "push", "--name", long_name, "--manifest", "-", "--base-url", platform.base_url]) == EXIT_USAGE
    array_manifest = tmp_path / "arr.json"
    array_manifest.write_text("[1,2]", encoding="utf-8")
    assert main(
        ["preset", "push", "--name", "x", "--manifest", str(array_manifest), "--base-url", platform.base_url]
    ) == EXIT_USAGE
    assert main(
        ["preset", "push", "--name", "x", "--manifest", str(tmp_path / "nope.json"), "--base-url", platform.base_url]
    ) == EXIT_USAGE
    err = capsys.readouterr().err
    assert "64 字" in err and "JSON 对象" in err and "读不到" in err
    assert platform.calls == []


def test_push_without_login(platform: FakePlatform, manifest_file: str, capsys: pytest.CaptureFixture[str]):
    capsys.readouterr()
    assert main(
        ["preset", "push", "--name", "x", "--manifest", manifest_file, "--base-url", platform.base_url]
    ) == EXIT_AUTH
    assert "未登录" in capsys.readouterr().err


# ───────────────────────── preset ls ─────────────────────────


def test_ls_params_and_table(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    capsys.readouterr()
    assert main(
        ["preset", "ls", "--status", "published", "--limit", "5", "--base-url", platform.base_url]
    ) == EXIT_OK
    out = capsys.readouterr().out
    assert "ps_01J" in out and "晨会管家" in out and "已发布" in out
    assert "abcdef123456" in out, "digest 用短形式，但必须来自服务端"
    path = str(platform.calls_of("GET", "/v1/presets")[0]["path"])
    assert "orgId=org-a" in path and "status=published" in path and "limit=5" in path


def test_ls_all_follows_cursor(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    capsys.readouterr()
    assert main(["preset", "ls", "--all", "--base-url", platform.base_url]) == EXIT_OK
    out = capsys.readouterr().out
    assert "ps_01J" in out and "ps_01K" in out and "翻了 2 页" in out


def test_ls_empty(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    platform.presets_empty = True
    capsys.readouterr()
    assert main(["preset", "ls", "--base-url", platform.base_url]) == EXIT_OK
    assert "没有匹配的预设" in capsys.readouterr().out


# ───────────────────────── org config ─────────────────────────


def test_config_show(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    capsys.readouterr()
    assert main(["org", "config", "show", "--base-url", platform.base_url]) == EXIT_OK
    out = capsys.readouterr().out
    assert "战略部" in out and "u-1234  owner" in out and "2026-12-04T09:30:00.000Z" in out


def test_config_set_auto_if_match_from_get(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    capsys.readouterr()
    code = main(
        [
            "org", "config", "set", "--name", "战略部", "--responsibilities", "年度规划",
            "--subscription", "org.morning", "--member", "u-1234:owner", "--base-url", platform.base_url,
        ]
    )
    assert code == EXIT_OK
    put = platform.calls_of("PUT", "/v1/orgs/org-a/config")[0]
    assert put["if_match"] == "2026-12-04T09:30:00.000Z", "缺省 If-Match 必须是 GET 到的 updatedAt"
    assert put["body"] == {
        "name": "战略部",
        "responsibilities": "年度规划",
        "members": [{"uid": "u-1234", "role": "owner"}],
        "subscriptions": ["org.morning"],
        "schedules": [],
    }, "PUT 是全量替换：没给的字段必须显式给空值"


def test_config_set_uses_star_when_no_row(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    platform.config_get_status = 403
    capsys.readouterr()
    assert main(["org", "config", "set", "--name", "战略部", "--base-url", platform.base_url]) == EXIT_OK
    put = platform.calls_of("PUT", "/v1/orgs/org-a/config")[0]
    assert put["if_match"] == "*"
    assert "还没有配置行" in capsys.readouterr().err


def test_config_set_explicit_if_match_skips_get(platform: FakePlatform):
    login(platform.base_url)
    assert main(
        ["org", "config", "set", "--name", "战略部", "--if-match", "*", "--base-url", platform.base_url]
    ) == EXIT_OK
    assert platform.calls_of("GET", "/v1/orgs/") == [], "显式给了 If-Match 就不许再 GET"
    assert platform.calls_of("PUT", "/v1/orgs/org-a/config")[0]["if_match"] == "*"


def test_config_set_conflict_is_exit_7_with_current(
    platform: FakePlatform, capsys: pytest.CaptureFixture[str]
):
    login(platform.base_url)
    platform.put_status = 409
    capsys.readouterr()
    code = main(["org", "config", "set", "--name", "战略部", "--base-url", platform.base_url])
    err = capsys.readouterr().err
    assert code == EXIT_CONFLICT
    assert "2026-12-04T10:00:00.000Z" in err, "409 必须把 details.current 打出来"


def test_config_set_from_file(platform: FakePlatform, tmp_path: Path):
    login(platform.base_url)
    path = tmp_path / "org.json"
    path.write_text(json.dumps({"name": "战略部", "members": [], "subscriptions": [], "schedules": []}), encoding="utf-8")
    assert main(["org", "config", "set", "--file", str(path), "--base-url", platform.base_url]) == EXIT_OK
    body = platform.calls_of("PUT", "/v1/orgs/org-a/config")[0]["body"]
    assert body["name"] == "战略部" and body["members"] == []


def test_config_set_rejects_bad_member_and_file(platform: FakePlatform, tmp_path: Path, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    capsys.readouterr()
    assert main(
        ["org", "config", "set", "--name", "x", "--member", "u-1:admin", "--base-url", platform.base_url]
    ) == EXIT_USAGE
    assert "owner/member" in capsys.readouterr().err
    no_name = tmp_path / "no-name.json"
    no_name.write_text(json.dumps({"members": []}), encoding="utf-8")
    assert main(["org", "config", "set", "--file", str(no_name), "--base-url", platform.base_url]) == EXIT_USAGE
    assert "非空 name" in capsys.readouterr().err
    assert platform.calls_of("PUT", "/v1/orgs/") == []


def test_config_set_dry_run_sends_no_put(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    capsys.readouterr()
    assert main(["org", "config", "set", "--name", "战略部", "--dry-run", "--base-url", platform.base_url]) == EXIT_OK
    captured = capsys.readouterr()
    assert json.loads(captured.out.split("\nIf-Match")[0])["name"] == "战略部"
    assert "If-Match: <自动" in captured.err
    assert platform.calls == []


# ───────────────────────── 内部令牌兜底（B30-I23） ─────────────────────────


def test_ls_internal_token_when_no_credentials(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    """无本地凭据：preset ls 走内部路（x-internal-token），不带平台 Bearer。"""
    capsys.readouterr()
    code = main(
        ["preset", "ls", "--org", "org-a", "--internal-token", "internal-1",
         "--base-url", platform.base_url]
    )
    assert code == EXIT_OK
    list_call = platform.calls_of("GET", "/v1/presets")
    assert list_call
    assert list_call[0]["internal"] == "internal-1"
    assert list_call[0]["authorization"] is None

