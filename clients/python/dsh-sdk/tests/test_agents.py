"""B30-I08 `AgentsClient` / `Agent.run` 行为验收。

沿用 I59 的验收口径：真起一个 `http.server` 走真 HTTP，不打桩函数；CRUD 自动继承
`DshClient` 的 exchange / 401 重放，这层不重测。覆盖：

1. `create / list / get` 的请求体、查询参数与本地校验；
2. `Agent.run` 打开会话 → 提交 turn → NDJSON 逐行回调 → 收尾关会话；
3. 事件逐行原样透传（不改名、不加壳）；缺内部令牌 fail-closed；坏协议行报错。
"""

from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

import pytest

from dsh_sdk import (
    Agent,
    AgentsClient,
    DshClient,
    DshConfigError,
    DshHttpError,
)

AGENT_A = {
    "agentId": "agt_1",
    "name": "晨会管家",
    "orgId": "org-a",
    "status": "active",
    "createdAt": "2026-12-05T09:30:00.000Z",
}

# 桥原生 NDJSON 脚本（与 platform-core fake-bridge / bridge.test 同一套行类型）
SCRIPT_NORMAL = [
    '{"type":"status","phase":"turn_start","turn":1}',
    '{"type":"thinking","text":"用户想打个招呼，我读一下上下文。"}',
    '{"type":"text","text":"你好，我是晨会管家。"}',
    '{"type":"tool_call","callId":"c1","tool":"read","input":{"file_path":"/tmp/a.txt"}}',
    '{"type":"tool_result","callId":"c1","status":"completed","result":"一行文件内容"}',
    '{"type":"final","text":"你好，我是晨会管家。"}',
]


class FakePlatform:
    def __init__(self) -> None:
        self.calls: list[dict[str, object]] = []
        self.turn_script: list[str] = SCRIPT_NORMAL
        self.agents: list[dict[str, Any]] = [dict(AGENT_A)]
        fake = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args: object) -> None:
                pass

            def _json(self, status: int, payload: dict | None) -> None:
                body = b"" if payload is None else json.dumps(payload, ensure_ascii=False).encode()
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

            def _ndjson(self, lines: list[str]) -> None:
                body = ("\n".join(lines) + "\n").encode()
                self.send_response(200)
                self.send_header("content-type", "application/x-ndjson; charset=utf-8")
                self.send_header("content-length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_POST(self) -> None:  # noqa: N802
                self._record("POST")
                path = self.path.split("?")[0]
                if path == "/v1/auth/exchange":
                    return self._json(200, {"accessToken": "at-1", "tokenType": "Bearer",
                                            "expiresIn": 3600, "orgId": "org-a",
                                            "roles": ["owner"], "scope": ["agent:rw", "session:read"]})
                if path == "/v1/agents":
                    body = fake.calls[-1]["body"] or {}
                    created = {"agentId": "agt_new", "name": body["name"], "orgId": body.get("orgId"),
                               "status": "active", "createdAt": "2026-12-05T10:00:00.000Z"}
                    fake.agents.append(created)
                    return self._json(201, created)
                if path == "/internal/sessions":
                    token = self.headers.get("x-internal-token")
                    if token != "internal-1":
                        return self._json(401, {"error": {"code": "UNAUTHORIZED", "message": "无效内部令牌"}})
                    return self._json(200, {"sessionId": "s-run-1", "userId": "agt_1", "model": "dsh-default"})
                if path.endswith("/turns"):
                    token = self.headers.get("x-internal-token")
                    if token != "internal-1":
                        return self._json(401, {"error": {"code": "UNAUTHORIZED", "message": "无效内部令牌"}})
                    return self._ndjson(fake.turn_script)
                return self._json(404, {"error": {"code": "NOT_FOUND", "message": "no route"}})

            def do_GET(self) -> None:  # noqa: N802
                self._record("GET")
                path = self.path.split("?")[0]
                if path == "/v1/agents":
                    return self._json(200, {"items": fake.agents, "nextCursor": None, "hasMore": False})
                if path == "/v1/agents/agt_404":
                    return self._json(404, {"error": {"code": "AGENT_NOT_FOUND", "message": "gone"}})
                if path.startswith("/v1/agents/"):
                    return self._json(200, dict(AGENT_A))
                return self._json(404, {"error": {"code": "NOT_FOUND", "message": "no route"}})

            def do_DELETE(self) -> None:  # noqa: N802
                self._record("DELETE")
                self.send_response(204)
                self.send_header("content-length", "0")
                self.end_headers()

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

    def calls_of(self, method: str) -> list[dict[str, object]]:
        return [c for c in self.calls if c["method"] == method]


@pytest.fixture
def platform():
    with FakePlatform() as fake:
        yield fake


@pytest.fixture
def client(platform: FakePlatform):
    sdk = DshClient(platform.base_url, portal_token="portal-1")
    yield sdk
    sdk.close()


@pytest.fixture
def agents(client: DshClient):
    return AgentsClient(client, internal_token="internal-1")


# ───────────────────────── create ─────────────────────────


def test_create_sends_body_and_wraps_agent(platform: FakePlatform, agents: AgentsClient):
    agent = agents.create(name="  晨会管家 ", org_id="org-a", description="值班用")
    assert agent.agent_id == "agt_new"
    assert agent.name == "晨会管家" and agent.org_id == "org-a" and agent.status == "active"
    body = platform.calls_of("POST")[-1]["body"]
    assert body == {"name": "晨会管家", "orgId": "org-a", "description": "值班用"}


def test_create_org_id_omitted_when_none(platform: FakePlatform, agents: AgentsClient):
    agents.create(name="值班管家")
    body = platform.calls_of("POST")[-1]["body"]
    assert "orgId" not in body, "org_id=None 时不下发 orgId，由服务端落令牌组织"


def test_create_sends_preset_id(platform: FakePlatform, agents: AgentsClient):
    agents.create(name="绑定预设管家", org_id="org-a", preset_id="ps_1")
    body = platform.calls_of("POST")[-1]["body"]
    assert body["presetId"] == "ps_1"


def test_create_preset_id_omitted_when_none(platform: FakePlatform, agents: AgentsClient):
    agents.create(name="不绑预设管家")
    body = platform.calls_of("POST")[-1]["body"]
    assert "presetId" not in body, "preset_id=None 时不下发 presetId（不绑定）"


def test_create_rejects_blank_preset_id(agents: AgentsClient, platform: FakePlatform):
    with pytest.raises(ValueError, match="preset_id"):
        agents.create(name="x", preset_id="  ")
    assert platform.calls_of("POST") == [], "本地拦下的不许发请求"


def test_create_local_validation(agents: AgentsClient, platform: FakePlatform):
    with pytest.raises(ValueError, match="name 必填"):
        agents.create(name="  ")
    with pytest.raises(ValueError, match="64 字"):
        agents.create(name="x" * 65)
    with pytest.raises(ValueError, match="org_id"):
        agents.create(name="x", org_id="  ")
    assert platform.calls_of("POST") == [], "本地拦下的不许发请求"


# ───────────────────────── list / get ─────────────────────────


def test_list_query_params_and_page(platform: FakePlatform, agents: AgentsClient):
    page = agents.list(org_id="org-a", status="active", limit=20)
    assert page["hasMore"] is False and page["items"][0]["agentId"] == "agt_1"
    path = str(platform.calls_of("GET")[-1]["path"])
    assert "orgId=org-a" in path and "status=active" in path and "limit=20" in path


def test_list_rejects_bad_status(agents: AgentsClient, platform: FakePlatform):
    with pytest.raises(ValueError, match="status 只能是"):
        agents.list(org_id="org-a", status="archived")
    assert platform.calls_of("GET") == []


def test_get_wraps_agent(agents: AgentsClient):
    agent = agents.get("agt_1")
    assert isinstance(agent, Agent)
    assert agent.agent_id == "agt_1" and agent.name == "晨会管家"


def test_agent_wraps_preset_id(client: DshClient):
    bound = Agent(client, internal_token=None, data={**AGENT_A, "presetId": "ps_1"})
    assert bound.preset_id == "ps_1"
    unbound = Agent(client, internal_token=None, data=dict(AGENT_A))
    assert unbound.preset_id is None
    empty = Agent(client, internal_token=None, data={**AGENT_A, "presetId": ""})
    assert empty.preset_id is None


def test_get_propagates_404(agents: AgentsClient):
    with pytest.raises(DshHttpError) as info:
        agents.get("agt_404")
    assert info.value.status == 404 and info.value.code == "AGENT_NOT_FOUND"


# ───────────────────────── Agent.run ─────────────────────────


def testrun_opens_turn_streams_events_and_closes(
    platform: FakePlatform, agents: AgentsClient
):
    agent = agents.get("agt_1")
    seen: list[dict[str, Any]] = []
    result = agent.run("今天有什么安排？", on_event=seen.append)

    # 事件逐行原样透传：顺序与类型都不被改名/重排
    assert [e["type"] for e in seen] == [
        "status", "thinking", "text", "tool_call", "tool_result", "final",
    ]
    # 原生字段原样带回，SDK 不挑字段
    assert seen[3]["tool"] == "read" and seen[3]["callId"] == "c1"
    assert result.session_id == "s-run-1"
    assert result.event_count == 6
    assert result.final_text == "你好，我是晨会管家。"

    # 开会话：agent 预设走 metadata.agentPreset（与 CLI chat 同一通道）
    open_call = [c for c in platform.calls_of("POST") if c["path"] == "/internal/sessions"][0]
    assert open_call["body"] == {"userId": "agent:agt_1", "model": "dsh-default",
                                 "metadata": {"agentPreset": "agt_1"}}

    # turn 请求体：一条 user 消息
    turn_call = [c for c in platform.calls_of("POST") if str(c["path"]).endswith("/turns")][0]
    assert turn_call["body"] == {"messages": [{"role": "user", "content": "今天有什么安排？"}]}

    # 收尾关闭会话
    deletes = platform.calls_of("DELETE")
    assert len(deletes) == 1 and str(deletes[0]["path"]).startswith("/internal/sessions/s-run-1")


def test_run_collects_finish_reason_from_done(platform: FakePlatform, agents: AgentsClient):
    platform.turn_script = [
        '{"type":"status","phase":"turn_start","turn":1}',
        '{"type":"stream.delta","kind":"text","text":"续接后的回答"}',
        '{"type":"stream.done","text":"续接后的回答","finishReason":"stop",'
        '"usage":{"promptTokens":10,"completionTokens":3,"totalTokens":13}}',
    ]
    agent = agents.get("agt_1")
    result = agent.run("续一下")
    assert result.final_text == "续接后的回答"
    assert result.finish_reason == "stop"


def test_run_without_internal_token_fails_closed(client: DshClient, platform: FakePlatform):
    bare = AgentsClient(client)
    agent = Agent(client, internal_token=None, data=AGENT_A)
    with pytest.raises(DshConfigError, match="internal_token"):
        agent.run("你好")
    assert platform.calls == [], "缺内部令牌时一个请求都不发"


def test_run_rejects_empty_text(client: DshClient, platform: FakePlatform):
    agent = Agent(client, internal_token="internal-1", data=AGENT_A)
    with pytest.raises(ValueError, match="text 必填"):
        agent.run("   ")
    assert platform.calls == []


def test_run_malformed_ndjson_raises(platform: FakePlatform, agents: AgentsClient):
    platform.turn_script = ['{"type":"status","phase":"turn_start"}', "{这不是合法 JSON"]
    agent = agents.get("agt_1")
    with pytest.raises(ValueError, match="不是合法 JSON"):
        agent.run("坏协议行")


def test_run_end_to_end_through_fake_platform(platform: FakePlatform, agents: AgentsClient):
    """create → list → get → run 全链路对 fake 平台走真 HTTP。"""
    created = agents.create(name="端到端管家", org_id="org-a")
    listed = agents.list(org_id="org-a")
    assert any(a["agentId"] == created.agent_id for a in listed["items"])

    fetched = agents.get(created.agent_id if created.agent_id else "agt_1")
    seen: list[str] = []
    result = fetched.run("端到端跑一轮", on_event=lambda e: seen.append(str(e.get("type"))))
    assert "final" in seen and result.event_count == 6
