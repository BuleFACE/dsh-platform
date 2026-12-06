"""`dsh chat --agent` 的行为验收（B29-I54）：真 SSE、思考/正文分层、断流取舍。

假平台同时提供 facade 的两个入口：`/v1/chat/completions`（SSE）和 `/v1/auth/exchange`
（走平台令牌那条路时用）。不打桩 `DshClient`——"到底请求了哪个路径、Authorization 是谁、
body 里的 `metadata.agentPreset` 是不是 `--agent`"必须从线路上看（B29-I60fix 起 agent 走
metadata；`body.model` 仅审计，见 `test_chat_agent_goes_through_metadata_agent_preset`）。
"""

from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

from dsh_cli import credentials
from dsh_cli.__main__ import main
from dsh_cli.auth import EXIT_AUTH
from dsh_cli.chat import (
    EXIT_OK,
    EXIT_STREAM,
    EXIT_USAGE,
    Renderer,
    _delta_text,
    iter_sse_data,
)


def chunk(*, thinking: str = "", content: str = "", finish: str | None = None) -> bytes:
    delta: dict[str, str] = {}
    if thinking:
        delta["reasoning_content"] = thinking
    if content:
        delta["content"] = content
    payload = {"id": "c1", "object": "chat.completion.chunk", "choices": [{"index": 0, "delta": delta}]}
    if finish:
        payload["choices"][0]["finish_reason"] = finish
    return f"data: {json.dumps(payload)}\n\n".encode()


class FakeFacade:
    def __init__(self) -> None:
        self.requests: list[dict[str, object]] = []
        self.mode = "ok"  # ok | drop_after_content | drop_immediately | unauthorized | heartbeat
        self.completions_calls = 0
        facade = self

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
                entry = {
                    "path": self.path,
                    "authorization": self.headers.get("authorization"),
                    "body": json.loads(raw) if raw else None,
                }
                facade.requests.append(entry)

                if self.path.startswith("/v1/auth/exchange"):
                    return self._json(
                        200,
                        {
                            "accessToken": "at-1",
                            "tokenType": "Bearer",
                            "expiresIn": 3600,
                            "orgId": "org-a",
                            "roles": ["owner"],
                            "scope": ["session:read"],
                        },
                    )
                if facade.mode == "unauthorized":
                    return self._json(401, {"error": {"code": "UNAUTHORIZED", "message": "api key wrong"}})

                facade.completions_calls += 1
                self.send_response(200)
                self.send_header("content-type", "text/event-stream")
                self.send_header("cache-control", "no-cache, no-transform")
                # 故意不给 content-length：body 到连接关闭为止（这样"对端关连接"就是断流）
                self.end_headers()

                if facade.mode == "drop_immediately" and facade.completions_calls == 1:
                    self.close_connection = True
                    return
                if facade.mode == "heartbeat":
                    self.wfile.write(b": keep-alive\n\n")
                self.wfile.write(chunk(thinking="先想一下"))
                self.wfile.write(chunk(content="你好，"))
                if facade.mode == "drop_after_content":
                    self.wfile.flush()
                    self.close_connection = True
                    return
                if facade.mode == "drop_immediately" and facade.completions_calls == 1:  # pragma: no cover
                    return
                self.wfile.write(chunk(content="我是管家。"))
                self.wfile.write(b"data: [DONE]\n\n")
                self.wfile.flush()
                self.close_connection = True

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)

    def __enter__(self) -> "FakeFacade":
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
    monkeypatch.delenv("DSH_API_KEY", raising=False)
    monkeypatch.delenv("DSH_FACADE_BASE", raising=False)
    return home


@pytest.fixture
def facade():
    with FakeFacade() as fake:
        yield fake


def save_login(portal: str = "portal-1") -> None:
    credentials.save(
        credentials.Credentials(
            base_url="http://placeholder",
            portal_token=portal,
            access_token="at-0",
            org_id="org-a",
            roles=["owner"],
            scope=["session:read"],
            expires_at=1_900_000_000.0,
            saved_at=1_800_000_000.0,
        ),
        force_plaintext=True,
    )


# ───────────────────────── 纯解析 ─────────────────────────


def test_iter_sse_data_skips_heartbeat_and_ignores_non_data_lines():
    lines = [": keep-alive", "", "event: message", "id: 7", "data: {\"a\":1}", "", "data: [DONE]"]
    assert list(iter_sse_data(lines)) == ['{"a":1}', "[DONE]"]


def test_delta_text_splits_thinking_and_content():
    assert _delta_text({"reasoning_content": "想", "content": "说"}) == ("想", "说")
    assert _delta_text({"content": "只有正文"}) == ("", "只有正文")
    assert _delta_text({"role": "assistant"}) == ("", "")
    assert _delta_text(None) == ("", "")


def test_renderer_keeps_streams_apart():
    import io

    out, err = io.StringIO(), io.StringIO()
    r = Renderer(out, err)
    assert r.emitted is False
    r.thinking("先想一想")
    r.content("好的")
    assert r.emitted is True
    assert out.getvalue() == "好的"
    assert "先想一想" in err.getvalue() and "好的" not in err.getvalue()


# ───────────────────────── 真 SSE ─────────────────────────


def test_chat_renders_thinking_and_body_separately(
    facade: FakeFacade, capsys: pytest.CaptureFixture[str]
):
    code = main(["chat", "--agent", "a1", "--base-url", facade.base_url, "--api-key", "k1", "在吗"])
    captured = capsys.readouterr()
    assert code == EXIT_OK, captured.err
    assert "你好，我是管家。" in captured.out
    assert "先想一下" not in captured.out, "思考不能混进正文（管道里只应有答案）"
    assert "先想一下" in captured.err and "[思考]" in captured.err
    assert "[回答]" in captured.err


def test_chat_no_think_silences_reasoning(facade: FakeFacade, capsys: pytest.CaptureFixture[str]):
    code = main(
        ["chat", "--agent", "a1", "--base-url", facade.base_url, "--api-key", "k1", "--no-think", "在吗"]
    )
    captured = capsys.readouterr()
    assert code == EXIT_OK
    assert "我是管家。" in captured.out
    assert "先想一下" not in captured.err


def test_chat_request_shape(facade: FakeFacade):
    main(["chat", "--agent", "agent-7", "--base-url", facade.base_url, "--api-key", "k1", "你好", "呀"])
    request = facade.requests[-1]
    assert request["path"] == "/v1/chat/completions"
    assert request["authorization"] == "Bearer k1"
    body = request["body"]
    assert body["model"] == "agent-7", "model 保留，但只是审计名（引擎不拿它选 agent）"
    assert body["stream"] is True
    assert body["messages"] == [{"role": "user", "content": "你好 呀"}]


def test_chat_agent_goes_through_metadata_agent_preset(facade: FakeFacade):
    """B29-I60fix：`--agent` 的唯一生效通道是 `metadata.agentPreset`。

    引擎侧（`engine/dsh-bridge.adapter.ts`）只读 `request.metadata.agentPreset`，
    `body.model` 只落审计；这条用例把 body 形状钉死，防止有人"顺手"把 agent 塞回 model。
    """
    main(["chat", "--agent", "preset-chenhui", "--base-url", facade.base_url, "--api-key", "k1", "hi"])
    body = facade.requests[-1]["body"]
    assert body["metadata"] == {"agentPreset": "preset-chenhui"}
    assert body["model"] == "preset-chenhui"
    assert set(body) == {"model", "metadata", "messages", "stream"}, "多发字段会被 facade 静默丢弃，别加"


def test_chat_facade_base_override(facade: FakeFacade):
    main(
        [
            "chat",
            "--agent",
            "a1",
            "--base-url",
            facade.base_url,
            "--api-key",
            "k1",
            "--facade-base",
            "/api/dsh/v1/",
            "hi",
        ]
    )
    assert facade.requests[-1]["path"] == "/api/dsh/v1/chat/completions"


def test_chat_survives_heartbeat_frames(facade: FakeFacade, capsys: pytest.CaptureFixture[str]):
    facade.mode = "heartbeat"
    assert main(["chat", "--agent", "a1", "--base-url", facade.base_url, "--api-key", "k1", "hi"]) == EXIT_OK
    assert "我是管家。" in capsys.readouterr().out


def test_missing_agent_is_usage_error(facade: FakeFacade, capsys: pytest.CaptureFixture[str]):
    code = main(["chat", "--base-url", facade.base_url, "--api-key", "k1", "hi"])
    captured = capsys.readouterr()
    assert code == EXIT_USAGE
    assert "--agent" in captured.err
    assert facade.requests == [], "缺 --agent 不该打网络"


def test_missing_message_is_usage_error(
    facade: FakeFacade, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
):
    monkeypatch.setattr("sys.stdin.isatty", lambda: True, raising=False)
    code = main(["chat", "--agent", "a1", "--base-url", facade.base_url, "--api-key", "k1"])
    assert code == EXIT_USAGE
    assert "没有话可说" in capsys.readouterr().err


def test_message_can_come_from_stdin(
    facade: FakeFacade, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
):
    import io
    import sys

    monkeypatch.setattr("sys.stdin.isatty", lambda: False, raising=False)
    monkeypatch.setattr(sys, "stdin", io.StringIO("从标准输入来的一句话\n"))
    assert main(["chat", "--agent", "a1", "--base-url", facade.base_url, "--api-key", "k1"]) == EXIT_OK
    assert facade.requests[-1]["body"]["messages"][0]["content"] == "从标准输入来的一句话"


# ───────────────────────── 断流与重连 ─────────────────────────


def test_drop_after_content_is_reported_not_retried(
    facade: FakeFacade, capsys: pytest.CaptureFixture[str]
):
    facade.mode = "drop_after_content"
    code = main(["chat", "--agent", "a1", "--base-url", facade.base_url, "--api-key", "k1", "hi"])
    captured = capsys.readouterr()
    assert code == EXIT_STREAM
    assert facade.completions_calls == 1, "已经吐过内容就不能重发（facade 无续传，重发即新 turn）"
    assert "你好，" in captured.out, "已经收到的内容要留下"
    assert "流中断" in captured.err and "不支持续传" in captured.err


def test_drop_before_any_output_is_retried(
    facade: FakeFacade, capsys: pytest.CaptureFixture[str]
):
    facade.mode = "drop_immediately"
    code = main(["chat", "--agent", "a1", "--base-url", facade.base_url, "--api-key", "k1", "hi"])
    captured = capsys.readouterr()
    assert code == EXIT_OK, captured.err
    assert facade.completions_calls == 2, "一个字都没输出时才允许重发一次"
    assert "我是管家。" in captured.out
    assert "第 2 次连接正常收完" in captured.err


def test_facade_401_is_auth_error(facade: FakeFacade, capsys: pytest.CaptureFixture[str]):
    facade.mode = "unauthorized"
    code = main(["chat", "--agent", "a1", "--base-url", facade.base_url, "--api-key", "bad", "hi"])
    captured = capsys.readouterr()
    assert code == EXIT_AUTH
    assert "鉴权失败" in captured.err and "UNAUTHORIZED" in captured.err


def test_platform_token_mode_without_api_key(
    facade: FakeFacade, capsys: pytest.CaptureFixture[str]
):
    save_login()
    code = main(["chat", "--agent", "a1", "--base-url", facade.base_url, "hi"])
    captured = capsys.readouterr()
    assert code == EXIT_OK, captured.err
    paths = [r["path"] for r in facade.requests]
    assert paths[0].startswith("/v1/auth/exchange"), "没有 api-key 时先用门户令牌换平台令牌"
    assert paths[-1] == "/v1/chat/completions"
    assert facade.requests[-1]["authorization"] == "Bearer at-1"
    assert "shadow" in captured.err, "要明说这是 enforce 档的说法"


def test_chat_without_login_and_without_base_url(
    isolated_home: Path, capsys: pytest.CaptureFixture[str]
):
    code = main(["chat", "--agent", "a1", "--api-key", "k1", "hi"])
    assert code == EXIT_USAGE
    assert "平台地址" in capsys.readouterr().err
