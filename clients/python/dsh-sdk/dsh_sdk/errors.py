"""DSH Python SDK 的错误类型。

统一口径：**HTTP 非 2xx 一律抛 `DshHttpError`**，并把契约 §1.3 的错误信封
`{"error": {"code", "message"}}` 解析成 `code`/`message`（解析不出来就给空值，绝不猜语义）。
"""

from __future__ import annotations

from typing import Any, Mapping


class DshError(Exception):
    """SDK 所有异常的根（便于 CLI 一层 `except DshError` 收口）。"""


class DshConfigError(DshError):
    """配置不对：base_url 为空、CA 文件不存在、cookie 目录建不出来等。"""


class DshNetworkError(DshError):
    """连不上 / 连接中断（URLError、超时、TLS 握手失败）。"""


class DshAuthError(DshError):
    """换令牌失败：没有门户令牌、exchange 非 200、刷新后依然 401。

    `status`/`code` 保留服务端原值，便于 CLI 区分「令牌过期」与「不在任何组织」。
    """

    def __init__(self, message: str, *, status: int | None = None, code: str | None = None) -> None:
        super().__init__(message)
        self.status = status
        self.code = code


class DshHttpError(DshError):
    """非 2xx 的业务/协议错误（信封已解析）。"""

    def __init__(self, status: int, code: str, message: str, body: Any = None) -> None:
        super().__init__(f"HTTP {status} {code}: {message}")
        self.status = status
        self.code = code
        self.message = message
        self.body = body

    def __str__(self) -> str:
        return f"HTTP {self.status} {self.code}: {self.message}"

    @classmethod
    def from_response(cls, status: int, headers: Mapping[str, str], body: bytes) -> "DshHttpError":
        code = ""
        message = ""
        parsed: Any = None
        try:
            import json

            parsed = json.loads(body.decode("utf-8")) if body else None
        except (ValueError, UnicodeDecodeError):
            parsed = None
        if isinstance(parsed, dict):
            envelope = parsed.get("error")
            if isinstance(envelope, dict):
                code = str(envelope.get("code") or "")
                message = str(envelope.get("message") or "")
            elif isinstance(parsed.get("message"), str):
                message = str(parsed["message"])
        if message == "":
            message = headers.get("x-dsh-error") or f"HTTP {status}"
        return cls(status=status, code=code or "UNKNOWN", message=message, body=parsed)
