"""dsh_sdk：Python 客户端 SDK（B29-I51 起，I59 加三个高层封装）。

对外暴露：`DshClient`（唯一的 HTTP 层）、错误族、`build_ssl_context`，
以及 I59 的三组面：`TasksClient` / `EventsClient` / `SessionsClient`。

三组面都**只包一层**：拼参数、挡契约里最容易写歪的字段，然后原样返回服务端 JSON。
它们不新建连接、不缓存令牌、不重试——那些都在 `DshClient` 里，只有一份。
"""

from __future__ import annotations

from .client import (
    DEFAULT_TIMEOUT,
    REFRESH_SKEW_SECONDS,
    DshClient,
    DshResponse,
    DshStream,
    TokenSet,
    build_ssl_context,
)
from .cookies import default_cookie_path, load_jar, save_jar
from .errors import (
    DshAuthError,
    DshConfigError,
    DshError,
    DshHttpError,
    DshNetworkError,
)
from .agents import AGENT_STATUSES, AGENTS_PATH, Agent, AgentsClient, RunResult
from .events import DOMAINS, EVENTS_PATH, EventsClient, build_event, new_event_id
from .sessions import SESSIONS_PATH, SessionsClient
from .tasks import TASK_STATUSES, TASKS_PATH, TasksClient

__version__ = "0.2.0"

__all__ = [
    "DEFAULT_TIMEOUT",
    "DOMAINS",
    "EVENTS_PATH",
    "REFRESH_SKEW_SECONDS",
    "SESSIONS_PATH",
    "TASK_STATUSES",
    "TASKS_PATH",
    "AGENT_STATUSES",
    "AGENTS_PATH",
    "DshAuthError",
    "DshClient",
    "DshConfigError",
    "DshError",
    "DshHttpError",
    "DshNetworkError",
    "DshResponse",
    "DshStream",
    "Agent",
    "AgentsClient",
    "EventsClient",
    "RunResult",
    "SessionsClient",
    "TasksClient",
    "TokenSet",
    "__version__",
    "build_event",
    "build_ssl_context",
    "default_cookie_path",
    "load_jar",
    "new_event_id",
    "save_jar",
]
