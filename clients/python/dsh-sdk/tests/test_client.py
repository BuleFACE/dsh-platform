"""dsh_sdk 的行为验收：真起一个 http.server，走真 HTTP / cookie / SSE，不打桩函数。

覆盖（对应 I51 验收四条）：
- cookie jar 持久（跨客户端仍带会话 cookie）
- 401 → 换令牌 → 重放一次
- 轮换后旧 refresh 失效（旧 portal token 换不动，且**不循环**）
- 自签 CA 能配（`ssl.SSLContext` 层面）
"""

from __future__ import annotations

import json
import ssl
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest

from dsh_sdk import (
    DshAuthError,
    DshClient,
    DshConfigError,
    DshHttpError,
    DshNetworkError,
    build_ssl_context,
)


class FakeDsh:
    """一个够用的假平台：exchange / ping / sse / cookie-echo。"""

    def __init__(self) -> None:
        self.valid_portal = {"portal-1"}
        self.issued: list[str] = []
        self.exchange_calls: list[str | None] = []
        self.ping_calls: list[str | None] = []
        self.expires_in = 3600
        self.rotate_portal_to: str | None = None
        self.fail_ping_first_n = 0
        self.sse_status = 200
        self.sse_payload = "data: one\n\ndata: [DONE]\n\n"
        self.cookie_echo_seen: list[str | None] = []
        self.always_401 = False
        self.ping_status = 200

    # ── 路由 ──
    def handle(self, method: str, path: str, headers: dict[str, str], body: bytes) -> tuple[int, dict[str, str], bytes]:
        auth = headers.get("authorization")
        token = auth.split(" ", 1)[1] if auth and auth.startswith("Bearer ") else None
        if path == "/v1/auth/exchange":
            self.exchange_calls.append(token)
            if self.always_401 or token not in self.valid_portal:
                return 401, {}, self._err("UNAUTHORIZED", "门户令牌无效")
            self.issued.append(f"at-{len(self.issued) + 1}")
            payload: dict[str, Any] = {
                "accessToken": self.issued[-1],
                "tokenType": "Bearer",
                "expiresIn": self.expires_in,
                "orgId": "org-1",
                "roles": ["owner"],
                "scope": ["session:read", "task:rw"],
            }
            extra_headers = {"set-cookie": "portal_session=sess-1; Path=/"}
            if self.rotate_portal_to is not None:
                self.valid_portal = {self.rotate_portal_to}
                payload["portalToken"] = self.rotate_portal_to
                extra_headers["set-cookie"] = f"portal_session={self.rotate_portal_to}; Path=/"
            return 200, extra_headers, json.dumps(payload).encode()

        if path == "/v1/ping":
            self.ping_calls.append(token)
            if self.fail_ping_first_n > 0:
                self.fail_ping_first_n -= 1
                return 401, {}, self._err("EPOCH_STALE", "令牌已吊销")
            if self.ping_status >= 400:
                return self.ping_status, {}, self._err("ORG_MISMATCH", "该 uid 不在任何组织里")
            return 200, {}, b'{"ok": true}'

        if path == "/v1/sse":
            if self.sse_status == 401:
                self.sse_status = 200
                return 401, {}, self._err("EPOCH_STALE", "令牌已吊销")
            return 200, {"content-type": "text/event-stream"}, self.sse_payload.encode()

        if path == "/v1/echo-cookie":
            cookie = headers.get("cookie")
            self.cookie_echo_seen.append(cookie)
            return 200, {}, b"{}"

        return 404, {}, b'{"error":{"code":"NOT_FOUND","message":"no route"}}'

    @staticmethod
    def _err(code: str, message: str) -> bytes:
        return json.dumps({"error": {"code": code, "message": message}}, ensure_ascii=False).encode()


class _Handler(BaseHTTPRequestHandler):
    fake: FakeDsh

    def _serve(self, method: str) -> None:  # noqa: D401
        length = int(self.headers.get("content-length") or 0)
        body = self.rfile.read(length) if length else b""
        status, extra, payload = self.fake.handle(
            method,
            self.path.split("?", 1)[0],
            {k.lower(): v for k, v in self.headers.items()},
            body,
        )
        self.send_response(status)
        for key, value in extra.items():
            self.send_header(key, value)
        self.send_header("content-length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def do_GET(self) -> None:
        self._serve("GET")

    def do_POST(self) -> None:
        self._serve("POST")

    def log_message(self, *args: object) -> None:  # 静音
        pass


@pytest.fixture()
def fake():
    fake = FakeDsh()
    handler = type("Handler", (_Handler,), {"fake": fake})
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield fake, f"http://127.0.0.1:{server.server_port}"
    finally:
        server.shutdown()
        server.server_close()


# ───────────────────────── 构造与配置 ─────────────────────────


def test_base_url_required_and_validated():
    with pytest.raises(DshConfigError):
        DshClient("")
    with pytest.raises(DshConfigError):
        DshClient("ftp://example.com")
    with pytest.raises(DshConfigError):
        DshClient("dsh.example.com")


def test_missing_portal_token_raises_auth_error(fake):
    _, base = fake
    client = DshClient(base)
    with pytest.raises(DshAuthError) as exc:
        client.request("GET", "/v1/ping")
    assert "门户令牌" in str(exc.value)


# ───────────────────────── 换取令牌 ─────────────────────────


def test_exchange_then_platform_request(fake):
    fake_server, base = fake
    client = DshClient(base, portal_token="portal-1")
    response = client.request("GET", "/v1/ping")
    assert response.status == 200
    assert response.json() == {"ok": True}
    assert fake_server.exchange_calls == ["portal-1"]
    assert fake_server.ping_calls == ["at-1"]
    assert client.tokens is not None and client.tokens.org_id == "org-1"
    assert client.tokens.roles == ["owner"]


def test_token_reused_until_near_expiry(fake):
    fake_server, base = fake
    clock = {"now": 1000.0}
    client = DshClient(base, portal_token="portal-1", clock=lambda: clock["now"])
    client.request("GET", "/v1/ping")
    clock["now"] += 100
    client.request("GET", "/v1/ping")
    assert fake_server.exchange_calls == ["portal-1"], "未过期不该重复 exchange"
    clock["now"] += 3600  # 过期
    client.request("GET", "/v1/ping")
    assert len(fake_server.exchange_calls) == 2, "过期后必须重新 exchange"


def test_proactive_refresh_inside_skew_window(fake):
    fake_server, base = fake
    fake_server.expires_in = 30  # 小于 60s 的提前量
    clock = {"now": 1000.0}
    client = DshClient(base, portal_token="portal-1", clock=lambda: clock["now"])
    client.request("GET", "/v1/ping")
    sent_before = len(fake_server.exchange_calls)
    client.request("GET", "/v1/ping")
    assert len(fake_server.exchange_calls) == sent_before + 1


# ───────────────────────── 401 → 换 → 重放 ─────────────────────────


def test_401_refreshes_and_replays_exactly_once(fake):
    fake_server, base = fake
    fake_server.fail_ping_first_n = 1
    client = DshClient(base, portal_token="portal-1")
    response = client.request("GET", "/v1/ping")
    assert response.status == 200
    assert len(fake_server.ping_calls) == 2, "必须重放一次"
    assert len(fake_server.exchange_calls) == 2, "重放前必须换一次令牌"
    assert fake_server.ping_calls[0] != fake_server.ping_calls[1]


def test_401_twice_raises_auth_error_not_loop(fake):
    fake_server, base = fake
    fake_server.always_401 = True
    client = DshClient(base, portal_token="portal-1")
    with pytest.raises(DshAuthError) as exc:
        client.request("GET", "/v1/ping")
    assert exc.value.code == "UNAUTHORIZED"
    assert len(fake_server.exchange_calls) == 1, "exchange 只该试一次，不许循环"


# ───────────────────────── 轮换 ─────────────────────────


def test_portal_rotation_written_back(fake, tmp_path: Path):
    fake_server, base = fake
    fake_server.rotate_portal_to = "portal-2"
    jar = tmp_path / ".dsh" / "cookies.txt"
    client = DshClient(base, portal_token="portal-1", cookie_jar_path=jar)
    client.request("GET", "/v1/ping")
    assert client.portal_token == "portal-2", "响应里的新 portalToken 必须被采纳"
    assert jar.exists(), "轮换后 cookie 必须立刻落盘"
    assert "portal-2" in jar.read_text(encoding="utf-8")

    # 下一个客户端从同一 jar 起来，cookie 还在（这就是「持久化」的意义）
    second = DshClient(base, portal_token="portal-2", cookie_jar_path=jar)
    second.request("GET", "/v1/echo-cookie")
    assert fake_server.cookie_echo_seen[-1] is not None
    assert "portal_session=portal-2" in fake_server.cookie_echo_seen[-1]


def test_stale_portal_after_rotation_fails_fast(fake):
    fake_server, base = fake
    fake_server.rotate_portal_to = "portal-2"
    client = DshClient(base, portal_token="portal-1")
    client.request("GET", "/v1/ping")  # 服务端已把合法门户令牌换成 portal-2
    client.set_portal_token("portal-1")  # 模拟「旧 refresh 已失效」
    with pytest.raises(DshAuthError) as exc:
        client.refresh(force=True)
    assert exc.value.code == "UNAUTHORIZED"
    assert len(fake_server.exchange_calls) == 2, "旧门户令牌只该被试一次"


# ───────────────────────── 错误信封与网络 ─────────────────────────


def test_error_envelope_is_parsed(fake):
    fake_server, base = fake
    fake_server.ping_status = 403
    client = DshClient(base, portal_token="portal-1")
    with pytest.raises(DshHttpError) as exc:
        client.request("GET", "/v1/ping")
    assert exc.value.status == 403
    assert exc.value.code == "ORG_MISMATCH"
    assert "组织" in exc.value.message


def test_500_does_not_trigger_refresh(fake):
    fake_server, base = fake
    fake_server.ping_status = 500
    client = DshClient(base, portal_token="portal-1")
    with pytest.raises(DshHttpError) as exc:
        client.request("GET", "/v1/ping")
    assert exc.value.status == 500
    assert len(fake_server.exchange_calls) == 1, "5xx 不是令牌问题，不许换令牌"


def test_connection_error_is_wrapped():
    client = DshClient("http://127.0.0.1:9", portal_token="p")
    with pytest.raises(DshNetworkError):
        client.request("GET", "/v1/ping")


# ───────────────────────── 流 ─────────────────────────


def test_stream_401_refreshes_then_yields(fake):
    fake_server, base = fake
    fake_server.sse_status = 401
    client = DshClient(base, portal_token="portal-1")
    with client.stream("GET", "/v1/sse") as stream:
        lines = [line for line in stream.iter_lines() if line]
    assert lines == ["data: one", "data: [DONE]"]
    assert len(fake_server.exchange_calls) == 2


# ───────────────────────── TLS / CA ─────────────────────────


def test_build_ssl_context_default_verifies():
    ctx = build_ssl_context()
    assert ctx.verify_mode == ssl.CERT_REQUIRED
    assert ctx.check_hostname is True


def test_build_ssl_context_insecure(tmp_path: Path):
    ctx = build_ssl_context(None, verify=False)
    assert ctx.verify_mode == ssl.CERT_NONE
    assert ctx.check_hostname is False


def test_build_ssl_context_accepts_bundle(tmp_path: Path):
    bundle = tmp_path / "ca.pem"
    bundle.write_text(_SELF_SIGNED_PEM, encoding="utf-8")
    ctx = build_ssl_context(bundle)
    assert ctx.verify_mode == ssl.CERT_REQUIRED
    assert ctx.get_ca_certs(), "自签 CA 必须被真正加载进信任链"


def test_build_ssl_context_missing_and_broken(tmp_path: Path):
    with pytest.raises(DshConfigError):
        build_ssl_context(tmp_path / "nope.pem")
    broken = tmp_path / "broken.pem"
    broken.write_text("not a certificate\n", encoding="utf-8")
    with pytest.raises(DshConfigError):
        build_ssl_context(broken)


# 一张**公开的自签测试证书**（CN=dsh-client-test，仅用于验证「文件能被加载」，
# 不对应任何真实服务、不含私钥；私钥不入库，真联调在内网做）。
_SELF_SIGNED_PEM = """-----BEGIN CERTIFICATE-----
MIIBijCCAS+gAwIBAgIUIvRErfF9Wl/EvHOQUjPF0FKQMj4wCgYIKoZIzj0EAwIw
GjEYMBYGA1UEAwwPZHNoLWNsaWVudC10ZXN0MB4XDTI2MTIwNDEzMjQ1NVoXDTM2
MTIwMTEzMjQ1NVowGjEYMBYGA1UEAwwPZHNoLWNsaWVudC10ZXN0MFkwEwYHKoZI
zj0CAQYIKoZIzj0DAQcDQgAEtdoY1zVFNlZZqIYp1BhEaBI05sYrrheoxo2VJX8O
hbH6FIuH2xV07TfFVqXLOx1kd5qfNuS4eeYzYo7fMu7B5KNTMFEwHQYDVR0OBBYE
FKMmn18eVbnPInpmss6rytXNqflCMB8GA1UdIwQYMBaAFKMmn18eVbnPInpmss6r
ytXNqflCMA8GA1UdEwEB/wQFMAMBAf8wCgYIKoZIzj0EAwIDSQAwRgIhAJ96iJ3p
OCbOeGnM0aMe2gSnoHs1vlFsO7YWzsN+3h54AiEAk5ONpHnPDr9U8pUbNbJ/pxVR
tov4LDYt2r9o7aUl0cE=
-----END CERTIFICATE-----
"""
