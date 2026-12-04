"""dsh_sdk：Python 客户端 SDK（B29-I51 起）。

对外只暴露三样：`DshClient`、错误族、`build_ssl_context`。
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

__version__ = "0.1.0"

__all__ = [
    "DEFAULT_TIMEOUT",
    "REFRESH_SKEW_SECONDS",
    "DshAuthError",
    "DshClient",
    "DshConfigError",
    "DshError",
    "DshHttpError",
    "DshNetworkError",
    "DshResponse",
    "DshStream",
    "TokenSet",
    "__version__",
    "build_ssl_context",
    "default_cookie_path",
    "load_jar",
    "save_jar",
]
