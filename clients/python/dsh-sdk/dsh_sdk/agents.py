"""Agent 面高层封装（B30-I08）：`/v1/agents` 的 create / list / get，以及 `Agent.run` 一轮跑批。

沿用 I51/I59 的三条既有口径（不另建 HTTP 层、不缓存令牌、不重试）：

1. **只包一层**：方法只把参数拼对、把契约里最容易写歪的字段在本地挡掉，然后原样返回
   服务端 JSON；真正的 exchange / 401 重放 / cookie 都在 `DshClient` 里，只有一份。
2. **两套凭据不混**：CRUD（`/v1/agents`）走平台令牌（`agent:rw`）；`Agent.run` 打开会话、
   提交 turn 走内部令牌（`X-Internal-Token`，与 `SessionsClient` 同一 fail-closed 口径）。
3. **事件不改名、不加壳**：turn 回流是 NDJSON，每行一个 JSON 对象。这里只做逐行解码，
   把原样 dict 交给 `on_event`——**不重映射事件类型、不发明新事件名**。事件类型以仓内
   既有桥接 NDJSON 为准：`status / thinking / text / tool_call / tool_result / final`
   （外加 `error`）；服务端换成归一化 EngineEvent 形状时，本层依然逐行透传，不挑字段。

`Agent.run` 的流程（一轮）：打开一个会话 → 提交一条 user 消息的 turn → 逐行回调事件 →
收尾关闭会话。会话句柄不跨多次 `run` 复用（常驻进程池归后续 I12 `SdkHost`，本条不做）。
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from typing import Any, Callable, Iterator, Mapping

from .client import DshClient, DshResponse
from .errors import DshConfigError
from .sessions import SessionsClient

__all__ = [
    "AGENT_STATUSES",
    "AGENTS_PATH",
    "Agent",
    "AgentsClient",
    "RunResult",
]

AGENTS_PATH = "/v1/agents"

AGENT_STATUSES: tuple[str, ...] = ("active", "suspended", "retired")
"""与 `identity.repository.ts` 的 `AGENT_STATUSES` 同闭集。"""

DEFAULT_MODEL = "dsh-default"


@dataclass
class RunResult:
    """一轮跑批的收尾汇总。`events` 是本轮收到的全部事件（原样 dict，按到达序）。"""

    session_id: str
    events: list[dict[str, Any]] = field(default_factory=list)
    final_text: str = ""
    finish_reason: str | None = None

    @property
    def event_count(self) -> int:
        return len(self.events)


class Agent:
    """一条已注册的 agent 句柄。数据是服务端 `AgentView` 的原样副本。"""

    def __init__(
        self,
        client: DshClient,
        *,
        internal_token: str | None,
        data: Mapping[str, Any],
    ) -> None:
        self._client = client
        self._internal_token = internal_token
        self._data: dict[str, Any] = dict(data)

    # ───────────────────────── 只读视图 ─────────────────────────

    @property
    def agent_id(self) -> str:
        return str(self._data.get("agentId") or "")

    @property
    def name(self) -> str:
        return str(self._data.get("name") or "")

    @property
    def org_id(self) -> str | None:
        return self._data.get("orgId")

    @property
    def preset_id(self) -> str | None:
        """绑定的预设 ID；未绑定为 `None`（B30-I19 最小绑定回读）。"""
        value = self._data.get("presetId")
        return None if value is None or value == "" else str(value)

    @property
    def status(self) -> str:
        return str(self._data.get("status") or "")

    @property
    def created_at(self) -> str | None:
        return self._data.get("createdAt")

    @property
    def data(self) -> dict[str, Any]:
        """服务端原始视图（只读副本，改动不回写）。"""
        return dict(self._data)

    def __repr__(self) -> str:  # pragma: no cover - 排障用
        return f"Agent(agentId={self.agent_id!r}, name={self.name!r}, status={self.status!r})"

    # ───────────────────────── 一轮跑批 ─────────────────────────

    def run(
        self,
        text: str,
        *,
        on_event: Callable[[dict[str, Any]], None] | None = None,
        user_id: str | None = None,
        model: str = DEFAULT_MODEL,
        max_tokens: int | None = None,
        temperature: float | None = None,
        close_session: bool = True,
    ) -> RunResult:
        """打开一个会话跑一轮，逐行回调 NDJSON 事件，返回本轮汇总。

        - `text`：本轮 user 消息内容，必填且非空。
        - `on_event`：每解出一条事件就回调一次，参数是原样 dict；不给就只收不回调。
        - `user_id`：会话主体，缺省取 `agent:<agentId>`。
        - `max_tokens` / `temperature`：透传给 turn 请求（缺省不下发该键）。
        - `close_session`：本轮结束后是否关闭会话（默认关闭；常驻复用归后续 SdkHost）。
        """
        content = (text or "").strip()
        if content == "":
            raise ValueError("text 必填且不能为空（本轮 user 消息）")
        if self._internal_token is None:
            raise DshConfigError(
                "Agent.run 需要内部令牌：构造 AgentsClient 时要给 internal_token（X-Internal-Token）"
            )

        sessions = SessionsClient(self._client, internal_token=self._internal_token)
        principal = (user_id or "").strip() or f"agent:{self.agent_id}"
        opened = sessions.open(
            user_id=principal,
            model=model,
            # 选 agent 预设的唯一通道：metadata.agentPreset（与 CLI chat 同一口径）
            metadata={"agentPreset": self.agent_id},
        )
        session_id = str(opened.get("sessionId") or "")
        if session_id == "":
            raise ValueError("会话打开响应缺少 sessionId")

        turn_body: dict[str, Any] = {
            "messages": [{"role": "user", "content": content}],
        }
        if max_tokens is not None:
            turn_body["maxTokens"] = int(max_tokens)
        if temperature is not None:
            turn_body["temperature"] = float(temperature)

        result = RunResult(session_id=session_id)
        try:
            stream = self._client.stream(
                "POST",
                f"/internal/sessions/{session_id}/turns",
                json_body=turn_body,
                auth="none",
                headers={"x-internal-token": self._internal_token},
            )
            with stream:
                for event in _iter_ndjson(stream.iter_lines()):
                    result.events.append(event)
                    _collect_final(event, result)
                    if on_event is not None:
                        on_event(event)
        finally:
            if close_session:
                # 收尾关会话失败不掩盖本轮跑批的主错误（会话回收由平台 TTL 兜底）
                try:
                    sessions.close(session_id, reason="sdk-run")
                except Exception:  # noqa: BLE001 - 收尾旁路，不阻断主流程
                    pass
        return result


class AgentsClient:
    """`/v1/agents` 四个动作 + 句柄包装。构造一次复用，内部不持有连接。"""

    def __init__(self, client: DshClient, *, internal_token: str | None = None) -> None:
        self._client = client
        self._internal_token = (internal_token or "").strip() or None

    @property
    def has_internal_token(self) -> bool:
        return self._internal_token is not None

    # ───────────────────────── 写 ─────────────────────────

    def create(
        self,
        *,
        name: str,
        org_id: str | None = None,
        description: str = "",
        preset_id: str | None = None,
    ) -> Agent:
        """注册 agent。`org_id=None` 时不下发 orgId，由服务端落令牌绑定组织。

        `preset_id` 可选：绑定既有预设；服务端校验预设存在性，不存在回 `404 PRESET_NOT_FOUND`。
        """
        if not isinstance(name, str) or name.strip() == "":
            raise ValueError("name 必填且不能为空")
        if len(name.strip()) > 64:
            raise ValueError("name 最多 64 字")
        body: dict[str, Any] = {"name": name.strip(), "description": description or ""}
        if org_id is not None:
            if not str(org_id).strip():
                raise ValueError("org_id 不能为空串（要缺省就传 None）")
            body["orgId"] = str(org_id).strip()
        if preset_id is not None:
            if not str(preset_id).strip():
                raise ValueError("preset_id 不能为空串（要缺省就传 None）")
            body["presetId"] = str(preset_id).strip()
        payload = self._json(
            self._client.request("POST", AGENTS_PATH, json_body=body)
        )
        return Agent(self._client, internal_token=self._internal_token, data=payload)

    # ───────────────────────── 读 ─────────────────────────

    def list(
        self,
        *,
        org_id: str,
        status: str | None = None,
        limit: int | None = None,
        cursor: str | None = None,
    ) -> dict[str, Any]:
        """一页 agent。返回 `{items, nextCursor, hasMore, ...}` 原样（不替调用方拆）。"""
        if not str(org_id or "").strip():
            raise ValueError("org_id 必填（契约 §3.1-A3 列表查询）")
        if status is not None and status not in AGENT_STATUSES:
            raise ValueError(f"status 只能是 {'/'.join(AGENT_STATUSES)}，收到 {status!r}")
        params: dict[str, str] = {"orgId": str(org_id).strip()}
        if status:
            params["status"] = status
        if limit is not None:
            params["limit"] = str(int(limit))
        if cursor:
            params["cursor"] = cursor
        return self._json(
            self._client.request("GET", AGENTS_PATH, params=params)
        )

    def get(self, agent_id: str) -> Agent:
        """按 agentId 取一条。"""
        if not str(agent_id or "").strip():
            raise ValueError("agent_id 必填")
        payload = self._json(
            self._client.request("GET", f"{AGENTS_PATH}/{agent_id.strip()}")
        )
        return Agent(self._client, internal_token=self._internal_token, data=payload)

    # ───────────────────────── 内部 ─────────────────────────

    @staticmethod
    def _json(response: DshResponse) -> dict[str, Any]:
        payload = response.json()
        if not isinstance(payload, dict):
            raise ValueError(f"agent 端点应回对象（§3.1-A3），收到 {type(payload).__name__}")
        return payload


# ───────────────────────── NDJSON 解码 ─────────────────────────


def _iter_ndjson(lines: Iterator[str]) -> Iterator[dict[str, Any]]:
    """逐行解 NDJSON：空行 / 心跳注释行跳过；非合法 JSON 抛 `ValueError`（协议错误）。"""
    for line in lines:
        text = (line or "").strip()
        if text == "" or text.startswith(":"):
            continue
        try:
            event = json.loads(text)
        except ValueError as exc:
            raise ValueError(f"turn 回流不是合法 JSON：{text[:120]!r}") from exc
        if not isinstance(event, dict):
            raise ValueError(f"turn 回流事件必须是对象，收到 {type(event).__name__}")
        yield event


def _collect_final(event: Mapping[str, Any], result: RunResult) -> None:
    """从收尾事件里回填正文 / 结束原因。两类形状都认：桥原生 `final` 与归一化 `stream.done`。"""
    kind = str(event.get("type") or "")
    if kind not in ("final", "stream.done"):
        return
    text = event.get("text")
    if isinstance(text, str) and text != "":
        result.final_text = text
    reason = event.get("finishReason")
    if reason is not None:
        result.finish_reason = str(reason)
