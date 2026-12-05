"""`dsh plugin ls / get / set` 的行为验收（B30-I11）。

假平台提供：`POST /v1/auth/exchange`（换平台令牌）、`GET /v1/presets/:id`（带 manifest）、
`PUT /v1/presets/:id`（回写 manifest；写后 GET 能读回，用于 set/get 一致性断言）。
"""

from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

from dsh_cli import credentials
from dsh_cli.__main__ import all_commands, main
from dsh_cli.plugin import EXIT_AUTH, EXIT_CONFLICT, EXIT_OK, EXIT_REMOTE_MISSING, EXIT_USAGE

PRESET = {
    "presetId": "ps_01J",
    "name": "晨会管家",
    "orgId": "org-a",
    "version": 1,
    "status": "draft",
    "digest": "sha256:abcdef1234567890",
    "manifest": {
        "systemPrompt": "你是组织记忆管家：先检索已有记忆，再结合当前问题作答。",
        "model": "default",
        "plugins": [
            {
                "name": "org-memory",
                "package": "@dsh/plugin-memory",
                "config": {"store": "${MEMORY_STORE}", "scope": "session"},
            },
            {
                "name": "kb",
                "package": "@dsh/plugin-kb",
                "config": {"endpoint": "https://kb.local", "apiKey": "${KB_API_KEY}"},
            },
        ],
    },
}


class FakePlatform:
    def __init__(self) -> None:
        self.calls: list[dict[str, object]] = []
        self.preset: dict = json.loads(json.dumps(PRESET))
        self.get_status = 200
        self.put_status = 200
        self.put_payloads: list[dict[str, object]] = []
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
                if self.path.startswith("/v1/auth/exchange"):
                    return self._json(
                        200,
                        {
                            "accessToken": "at-1",
                            "tokenType": "Bearer",
                            "expiresIn": 3600,
                            "orgId": "org-a",
                            "roles": ["owner"],
                            "scope": ["preset:rw", "preset:read"],
                        },
                    )
                return self._json(404, {"error": {"code": "NOT_FOUND", "message": "no route"}})

            def do_GET(self) -> None:  # noqa: N802
                self._record("GET")
                path = self.path.split("?")[0]
                if path.startswith("/v1/presets/"):
                    if fake.get_status != 200:
                        return self._json(
                            fake.get_status,
                            {"error": {"code": "PRESET_NOT_FOUND", "message": "gone"}},
                        )
                    return self._json(200, fake.preset)
                return self._json(404, {"error": {"code": "NOT_FOUND", "message": "no route"}})

            def do_PUT(self) -> None:  # noqa: N802
                raw = self._record("PUT")
                path = self.path.split("?")[0]
                if fake.put_status == 409:
                    return self._json(409, {"error": {"code": "CONFLICT", "message": "版本已被改写"}})
                if path.startswith("/v1/presets/"):
                    body = json.loads(raw) if raw else {}
                    fake.put_payloads.append(body)
                    if isinstance(body, dict) and isinstance(body.get("manifest"), dict):
                        fake.preset = {**fake.preset, "manifest": body["manifest"]}
                    return self._json(200, fake.preset)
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


def login(base_url: str, org: str = "org-a") -> None:
    credentials.save(
        credentials.Credentials(
            base_url=base_url,
            portal_token="portal-1",
            access_token="at-0",
            org_id=org,
            roles=["owner"],
            scope=["preset:rw", "preset:read"],
            expires_at=1_900_000_000.0,
            saved_at=1_800_000_000.0,
        ),
        force_plaintext=True,
    )


def _plugin(platform: FakePlatform, name: str) -> dict:
    for entry in platform.preset["manifest"]["plugins"]:
        if entry["name"] == name:
            return entry
    raise AssertionError(f"fake 预设里没有插件 {name}")


# ───────────────────────── 注册 ─────────────────────────


def test_command_registered_and_resolves():
    table = all_commands()
    assert "plugin" in table
    module_name, runner_name, _help = table["plugin"]
    import importlib

    module = importlib.import_module(f"dsh_cli.{module_name}")
    assert callable(getattr(module, runner_name))


# ───────────────────────── ls ─────────────────────────


def test_ls_lists_plugins(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    capsys.readouterr()
    code = main(["plugin", "ls", "ps_01J", "--base-url", platform.base_url])
    out = capsys.readouterr().out
    assert code == EXIT_OK
    assert "org-memory" in out and "@dsh/plugin-memory" in out
    assert "kb" in out and "@dsh/plugin-kb" in out
    get_call = platform.calls_of("GET", "/v1/presets/ps_01J")
    assert get_call, "ls 必须 GET 预设 manifest"
    assert get_call[0]["authorization"] == "Bearer at-1"


def test_ls_empty_plugins(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    platform.preset["manifest"]["plugins"] = []
    capsys.readouterr()
    code = main(["plugin", "ls", "ps_01J", "--base-url", platform.base_url])
    assert code == EXIT_OK
    assert "预设还没有插件" in capsys.readouterr().out


def test_ls_json_is_raw_plugins(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    capsys.readouterr()
    code = main(["plugin", "ls", "ps_01J", "--json", "--base-url", platform.base_url])
    assert code == EXIT_OK
    body = json.loads(capsys.readouterr().out)
    assert [p["name"] for p in body["plugins"]] == ["org-memory", "kb"]


# ───────────────────────── get ─────────────────────────


def test_get_prints_plugin_config(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    capsys.readouterr()
    code = main(["plugin", "get", "ps_01J", "org-memory", "--base-url", platform.base_url])
    out = capsys.readouterr().out
    assert code == EXIT_OK
    assert "org-memory" in out and "@dsh/plugin-memory" in out
    assert "store=${MEMORY_STORE}" in out and "scope=session" in out


def test_get_missing_plugin_is_remote_missing(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    capsys.readouterr()
    code = main(["plugin", "get", "ps_01J", "no-such", "--base-url", platform.base_url])
    assert code == EXIT_REMOTE_MISSING
    assert "no-such" in capsys.readouterr().err
    assert platform.calls_of("PUT", "/v1/presets/") == []


def test_get_preset_404_is_remote_missing(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    platform.get_status = 404
    capsys.readouterr()
    code = main(["plugin", "get", "ps-404", "kb", "--base-url", platform.base_url])
    assert code == EXIT_REMOTE_MISSING
    assert "PRESET_NOT_FOUND" in capsys.readouterr().err


# ───────────────────────── set ─────────────────────────


def test_set_kv_merges_and_get_echoes_consistent(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    capsys.readouterr()
    code = main(
        [
            "plugin",
            "set",
            "ps_01J",
            "org-memory",
            "scope=channel",
            "--base-url",
            platform.base_url,
        ]
    )
    assert code == EXIT_OK

    put = platform.calls_of("PUT", "/v1/presets/ps_01J")
    assert put, "set 必须走平台 API 回写"
    manifest = put[0]["body"]["manifest"]
    entry = next(p for p in manifest["plugins"] if p["name"] == "org-memory")
    assert entry["package"] == "@dsh/plugin-memory"
    assert entry["config"] == {"store": "${MEMORY_STORE}", "scope": "channel"}, "未给的键必须保留"
    # 其他 manifest 字段不得被抹掉
    assert manifest["systemPrompt"].startswith("你是组织记忆管家")
    assert manifest["model"] == "default"

    # set 后 get 回显一致
    capsys.readouterr()
    code = main(["plugin", "get", "ps_01J", "org-memory", "--base-url", platform.base_url])
    out = capsys.readouterr().out
    assert code == EXIT_OK
    assert "scope=channel" in out and "store=${MEMORY_STORE}" in out


def test_set_json_object_replaces_config(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    capsys.readouterr()
    code = main(
        [
            "plugin",
            "set",
            "ps_01J",
            "kb",
            '{"endpoint": "https://kb.local", "apiKey": "${KB_API_KEY}", "channel": "default"}',
            "--base-url",
            platform.base_url,
        ]
    )
    assert code == EXIT_OK
    body = platform.put_payloads[-1]
    entry = next(p for p in body["manifest"]["plugins"] if p["name"] == "kb")
    assert entry["config"] == {
        "endpoint": "https://kb.local",
        "apiKey": "${KB_API_KEY}",
        "channel": "default",
    }


def test_set_new_plugin_appends_with_package(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    capsys.readouterr()
    code = main(
        [
            "plugin",
            "set",
            "ps_01J",
            "logger",
            "--package",
            "@dsh/plugin-logger",
            "level=info",
            "--base-url",
            platform.base_url,
        ]
    )
    assert code == EXIT_OK
    body = platform.put_payloads[-1]
    names = [p["name"] for p in body["manifest"]["plugins"]]
    assert names == ["org-memory", "kb", "logger"], "新插件追加在末尾，既有条目顺序不变"
    entry = next(p for p in body["manifest"]["plugins"] if p["name"] == "logger")
    assert entry["package"] == "@dsh/plugin-logger"
    assert entry["config"] == {"level": "info"}

    # 回读可见
    capsys.readouterr()
    code = main(["plugin", "get", "ps_01J", "logger", "--base-url", platform.base_url])
    out = capsys.readouterr().out
    assert code == EXIT_OK and "logger" in out and "@dsh/plugin-logger" in out


def test_set_new_plugin_requires_package(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    capsys.readouterr()
    code = main(["plugin", "set", "ps_01J", "logger", "level=info", "--base-url", platform.base_url])
    assert code == EXIT_USAGE
    assert "--package" in capsys.readouterr().err
    assert platform.put_payloads == []


def test_set_rejects_plaintext_secret(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    capsys.readouterr()
    code = main(
        ["plugin", "set", "ps_01J", "org-memory", "apiKey=sk-abc123", "--base-url", platform.base_url]
    )
    assert code == EXIT_USAGE
    err = capsys.readouterr().err
    assert "明文密钥" in err and "apiKey" in err
    assert platform.put_payloads == [], "本地拒掉，不得发回写请求"


def test_set_rejects_plaintext_secret_nested(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    capsys.readouterr()
    code = main(
        [
            "plugin",
            "set",
            "ps_01J",
            "kb",
            '{"nested": {"secret": "plain-token"}}',
            "--base-url",
            platform.base_url,
        ]
    )
    assert code == EXIT_USAGE
    assert "nested.secret" in capsys.readouterr().err
    assert platform.put_payloads == []


def test_set_accepts_variable_reference_secret(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    capsys.readouterr()
    code = main(
        ["plugin", "set", "ps_01J", "kb", "apiKey=${KB_API_KEY}", "--base-url", platform.base_url]
    )
    assert code == EXIT_OK
    entry = _plugin(platform, "kb")
    assert entry["config"]["apiKey"] == "${KB_API_KEY}"


def test_set_rejects_malformed_config(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    capsys.readouterr()
    code = main(["plugin", "set", "ps_01J", "kb", "not-a-kv", "--base-url", platform.base_url])
    assert code == EXIT_USAGE
    assert "key=value" in capsys.readouterr().err
    assert platform.put_payloads == []


def test_set_dry_run_sends_no_put(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    capsys.readouterr()
    code = main(
        [
            "plugin",
            "set",
            "ps_01J",
            "org-memory",
            "scope=channel",
            "--dry-run",
            "--base-url",
            platform.base_url,
        ]
    )
    assert code == EXIT_OK
    body = json.loads(capsys.readouterr().out.split("\n（--dry-run")[0])
    assert body["manifest"]["plugins"][0]["config"]["scope"] == "channel"
    assert platform.put_payloads == []


def test_set_without_login(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    capsys.readouterr()
    code = main(["plugin", "set", "ps_01J", "kb", "endpoint=https://x.local", "--base-url", platform.base_url])
    assert code == EXIT_AUTH
    assert "未登录" in capsys.readouterr().err
    assert platform.calls == []


def test_set_conflict_is_exit_7(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    platform.put_status = 409
    capsys.readouterr()
    code = main(["plugin", "set", "ps_01J", "kb", "channel=default", "--base-url", platform.base_url])
    assert code == EXIT_CONFLICT
    assert "CONFLICT" in capsys.readouterr().err


def test_set_rejects_bad_plugin_name(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    login(platform.base_url)
    capsys.readouterr()
    code = main(["plugin", "set", "ps_01J", "bad name", "--base-url", platform.base_url])
    assert code == EXIT_USAGE
    assert "非法" in capsys.readouterr().err
    assert platform.put_payloads == []


# ───────────────────────── 内部令牌兜底（B30-I23） ─────────────────────────


def test_set_internal_token_when_no_credentials(platform: FakePlatform, capsys: pytest.CaptureFixture[str]):
    """无本地凭据：plugin set 走内部路（先 GET 回读、再 PUT 回写都带 x-internal-token）。"""
    capsys.readouterr()
    code = main(
        [
            "plugin", "set", "ps_01J", "kb", "endpoint=https://x.local",
            "--internal-token", "internal-1", "--base-url", platform.base_url,
        ]
    )
    assert code == EXIT_OK
    get_call = platform.calls_of("GET", "/v1/presets/ps_01J")
    put_call = platform.calls_of("PUT", "/v1/presets/ps_01J")
    assert get_call and put_call
    assert get_call[0]["internal"] == "internal-1" and get_call[0]["authorization"] is None
    assert put_call[0]["internal"] == "internal-1" and put_call[0]["authorization"] is None

