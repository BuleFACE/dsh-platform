"""DSH 平台 Python SDK 的核心 HTTP 客户端（B29-I51）。

三件事必须说清楚，否则后面每条都会各写一套：

1. **认证只有一条路**：门户 accessToken → `POST /v1/auth/exchange` → 平台访问令牌。
   契约 §2.2 明确「刷新走重新 exchange，不做 refresh token」，所以这里的 `refresh()`
   就是**再换一次**，不存在第二套生命周期。
2. **401 的处置只有一种**：换一次令牌、**原请求重放一次**，仍 401 就抛 `DshAuthError`。
   绝不循环——循环会把「令牌彻底坏了」伪装成「网络慢」。
3. **cookie jar 是会话本体**：门户轮换 cookie 时（exchange 响应带新 cookie / 新
   `portalToken`）立刻回写磁盘，否则下一次进程启动就是过期会话。
"""

from __future__ import annotations

import json
import ssl
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from http.cookiejar import LWPCookieJar
from pathlib import Path
from typing import Any, Callable, Iterator, Mapping

from .cookies import load_jar, save_jar
from .errors import DshAuthError, DshConfigError, DshHttpError, DshNetworkError

__all__ = [
    "DEFAULT_TIMEOUT",
    "REFRESH_SKEW_SECONDS",
    "DshClient",
    "DshResponse",
    "DshStream",
    "TokenSet",
    "build_ssl_context",
]

DEFAULT_TIMEOUT = 30.0
"""普通请求超时（SSE 另给，见 `stream()`）。"""

REFRESH_SKEW_SECONDS = 60.0
"""提前多少秒主动换令牌：少一轮「刚好过期」的 401 往返。"""

USER_AGENT = "dsh-python-sdk/0.1"


def build_ssl_context(ca_bundle: str | Path | None = None, *, verify: bool = True) -> ssl.SSLContext:
    """构造 TLS 上下文。

    - `verify=True`（默认）：系统信任链；给了 `ca_bundle` 就用它（自签 CA / 内网 CA）。
    - `verify=False`：关校验（**只给排障用**，CLI 里要 `--insecure` 显式打开）。
    """
    if not verify:
        ctx = ssl.create_default_context()
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE
        return ctx
    if ca_bundle is None:
        return ssl.create_default_context()
    path = Path(ca_bundle).expanduser()
    if not path.exists():
        raise DshConfigError(f"CA 文件不存在：{path}")
    try:
        return ssl.create_default_context(cafile=str(path))
    except ssl.SSLError as exc:
        raise DshConfigError(f"CA 文件无法加载：{path}（{exc}）") from exc


@dataclass
class TokenSet:
    """一次 exchange 的产物。`expires_at` 用本地时钟的绝对秒，便于判「快过期了」。"""

    access_token: str
    token_type: str
    expires_at: float
    org_id: str | None = None
    roles: list[str] = field(default_factory=list)
    scope: list[str] = field(default_factory=list)

    def expires_in(self, now: float) -> float:
        return self.expires_at - now

    def as_dict(self) -> dict[str, Any]:
        return {
            "accessToken": self.access_token,
            "tokenType": self.token_type,
            "expiresAt": self.expires_at,
            "orgId": self.org_id,
            "roles": list(self.roles),
            "scope": list(self.scope),
        }


@dataclass
class DshResponse:
    """非流式响应：状态 + 头 + 原始 body（`json()` 才解析）。"""

    status: int
    headers: Mapping[str, str]
    body: bytes

    def json(self) -> Any:
        if not self.body:
            return None
        return json.loads(self.body.decode("utf-8"))

    def text(self) -> str:
        return self.body.decode("utf-8", errors="replace")


class DshStream:
    """SSE / NDJSON 流：逐行给调用方，`close()` 一定释放连接。"""

    def __init__(self, raw: Any) -> None:  # http.client.HTTPResponse
        self._raw = raw

    def iter_lines(self, *, decode: str = "utf-8") -> Iterator[str]:
        for chunk in self._raw:
            yield chunk.decode(decode, errors="replace").rstrip("\r\n")

    def close(self) -> None:
        try:
            self._raw.close()
        except Exception:  # pragma: no cover - 已断开的连接
            pass

    def __enter__(self) -> "DshStream":
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()


class DshClient:
    """一个 base_url 一个客户端；线程安全不是目标（CLI 单线程，SDK 由调用方串行）。"""

    def __init__(
        self,
        base_url: str,
        *,
        portal_token: str | None = None,
        portal_token_provider: Callable[[], str | None] | None = None,
        access_token: str | None = None,
        access_token_expires_at: float | None = None,
        access_token_org_id: str | None = None,
        cookie_jar_path: str | Path | None = None,
        ca_bundle: str | Path | None = None,
        verify_tls: bool = True,
        timeout: float = DEFAULT_TIMEOUT,
        clock: Callable[[], float] = time.time,
        on_token_refreshed: Callable[[TokenSet], None] | None = None,
    ) -> None:
        base = (base_url or "").strip().rstrip("/")
        if base == "":
            raise DshConfigError("base_url 不能为空（例：https://dsh.example.com）")
        parsed = urllib.parse.urlparse(base)
        if parsed.scheme not in ("http", "https") or parsed.netloc == "":
            raise DshConfigError(f"base_url 非法：{base_url}")
        self.base_url = base
        self.timeout = float(timeout)
        self._clock = clock
        self._portal_token = (portal_token or "").strip() or None
        self._portal_token_provider = portal_token_provider
        self._cookie_path = None if cookie_jar_path is None else Path(cookie_jar_path).expanduser()
        self._jar: LWPCookieJar = load_jar(self._cookie_path)
        self._on_token_refreshed = on_token_refreshed
        self._tokens: TokenSet | None = None
        # B30-I17：允许直接注入一枚**已换好的**平台令牌（服务凭据换来的、无门户令牌的场景）。
        # 只在**没有门户令牌**时生效：有门户令牌就照旧每次 exchange（既有语义不变，
        # 门户侧轮换/吊销能立刻反映到下一次请求）。
        seeded = (access_token or "").strip()
        if seeded != "" and self.portal_token is None:
            expires_at = (
                float(access_token_expires_at)
                if access_token_expires_at is not None
                else self._clock() + 3600.0
            )
            self._tokens = TokenSet(
                access_token=seeded,
                token_type="Bearer",
                expires_at=expires_at,
                org_id=access_token_org_id,
                roles=[],
                scope=[],
            )
        self._context = build_ssl_context(ca_bundle, verify=verify_tls)
        self._opener = urllib.request.build_opener(
            urllib.request.HTTPCookieProcessor(self._jar),
            urllib.request.HTTPSHandler(context=self._context),
        )
        self.exchange_count = 0
        """本客户端生命周期里 exchange 被调用了几次（单测/排障用，不参与逻辑）。"""

    # ───────────────────────── 属性 ─────────────────────────

    @property
    def tokens(self) -> TokenSet | None:
        return self._tokens

    @property
    def portal_token(self) -> str | None:
        if self._portal_token_provider is not None:
            return self._portal_token_provider() or None
        return self._portal_token

    def set_portal_token(self, token: str | None) -> None:
        self._portal_token = (token or "").strip() or None
        if self._portal_token is not None:
            self._tokens = None  # 主体变了，旧平台令牌不能再复用

    def close(self) -> None:
        save_jar(self._jar, self._cookie_path)

    def __enter__(self) -> "DshClient":
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    # ───────────────────────── 令牌 ─────────────────────────

    def refresh(self, *, force: bool = False) -> TokenSet:
        """换一枚平台令牌。`force=False` 时若现有令牌还早就不打网络。"""
        now = self._clock()
        if (
            not force
            and self._tokens is not None
            and self._tokens.expires_in(now) > REFRESH_SKEW_SECONDS
        ):
            return self._tokens

        portal = self.portal_token
        if not portal:
            if self._tokens is not None:
                raise DshAuthError(
                    "平台令牌已过期，且本地没有门户令牌可换新的：重新 `dsh login`"
                    "（服务凭据登录就再用 --client-id/--client-secret 换一枚）"
                )
            raise DshAuthError("缺少门户令牌：先用 `dsh login` 或给 DshClient 传 portal_token")

        response = self._send(
            "POST",
            "/v1/auth/exchange",
            body=b"",
            headers={"accept": "application/json", "authorization": f"Bearer {portal}"},
        )
        self.exchange_count += 1
        if response.status != 200:
            error = DshHttpError.from_response(response.status, response.headers, response.body)
            raise DshAuthError(
                f"换令牌失败：{error.message}",
                status=error.status,
                code=error.code,
            )
        payload = response.json() or {}
        access = payload.get("accessToken")
        if not isinstance(access, str) or access == "":
            raise DshAuthError("换令牌响应缺少 accessToken")
        token = TokenSet(
            access_token=access,
            token_type=str(payload.get("tokenType") or "Bearer"),
            expires_at=now + float(payload.get("expiresIn") or 3600),
            org_id=payload.get("orgId"),
            roles=[str(r) for r in (payload.get("roles") or [])],
            scope=[str(s) for s in (payload.get("scope") or [])],
        )
        self._tokens = token

        # 门户轮换：响应体或头里带新 portal token 就立刻换掉并回写（否则下次进程启动是死会话）
        rotated = payload.get("portalToken") or response.headers.get("x-dsh-portal-token")
        if isinstance(rotated, str) and rotated.strip() != "":
            self._portal_token = rotated.strip()

        save_jar(self._jar, self._cookie_path)  # 轮换后的 cookie 落盘
        if self._on_token_refreshed is not None:
            self._on_token_refreshed(token)
        return token

    def ensure_token(self) -> str:
        token = self.refresh()
        return token.access_token

    # ───────────────────────── 请求 ─────────────────────────

    def request(
        self,
        method: str,
        path: str,
        *,
        json_body: Any = None,
        params: Mapping[str, str] | None = None,
        auth: str = "platform",
        headers: Mapping[str, str] | None = None,
    ) -> DshResponse:
        """普通请求：非 2xx 抛 `DshHttpError`；`auth="platform"` 时带平台令牌并做 401 重放。"""
        body = None
        if json_body is not None:
            body = json.dumps(json_body, ensure_ascii=False).encode("utf-8")
        response = self._send(
            method,
            path,
            body=body,
            headers=self._headers(auth, json_body is not None, headers),
            params=params,
        )
        if response.status == 401 and auth == "platform":
            # 只换一次、只重放一次（契约 §2.2：没有 refresh token，重试也变不出新凭据）
            self.refresh(force=True)
            response = self._send(
                method,
                path,
                body=body,
                headers=self._headers(auth, json_body is not None, headers),
                params=params,
            )
            if response.status == 401:
                error = DshHttpError.from_response(response.status, response.headers, response.body)
                raise DshAuthError(
                    f"重放后仍 401：{error.message}",
                    status=error.status,
                    code=error.code,
                )
        if response.status >= 400:
            raise DshHttpError.from_response(response.status, response.headers, response.body)
        return response

    def stream(
        self,
        method: str,
        path: str,
        *,
        json_body: Any = None,
        auth: str = "platform",
        headers: Mapping[str, str] | None = None,
        timeout: float | None = None,
    ) -> DshStream:
        """流式请求（SSE / NDJSON）。401 同样只换一次并重放一次；之后交给调用方逐行读。"""
        body = None
        if json_body is not None:
            body = json.dumps(json_body, ensure_ascii=False).encode("utf-8")
        raw, status, resp_headers = self._open(
            method,
            path,
            body=body,
            headers=self._headers(auth, json_body is not None, headers),
            timeout=timeout,
        )
        if status == 401 and auth == "platform":
            raw.close()
            self.refresh(force=True)
            raw, status, resp_headers = self._open(
                method,
                path,
                body=body,
                headers=self._headers(auth, json_body is not None, headers),
                timeout=timeout,
            )
            if status == 401:
                payload = raw.read()
                raw.close()
                error = DshHttpError.from_response(status, resp_headers, payload)
                raise DshAuthError(
                    f"重放后仍 401：{error.message}",
                    status=error.status,
                    code=error.code,
                )
        if status >= 400:
            payload = raw.read()
            raw.close()
            raise DshHttpError.from_response(status, resp_headers, payload)
        return DshStream(raw)

    # ───────────────────────── 内部 ─────────────────────────

    def _headers(
        self,
        auth: str,
        has_json: bool,
        extra: Mapping[str, str] | None,
    ) -> dict[str, str]:
        headers = {"user-agent": USER_AGENT, "accept": "application/json"}
        if has_json:
            headers["content-type"] = "application/json"
        if auth == "platform":
            headers["authorization"] = f"Bearer {self.ensure_token()}"
        elif auth == "portal":
            portal = self.portal_token
            if not portal:
                raise DshAuthError("缺少门户令牌")
            headers["authorization"] = f"Bearer {portal}"
        elif auth != "none":
            raise DshConfigError(f"未知 auth 模式：{auth}")
        if extra:
            headers.update({k.lower(): v for k, v in extra.items()})
        return headers

    def _url(self, path: str, params: Mapping[str, str] | None) -> str:
        url = f"{self.base_url}/{path.lstrip('/')}"
        if params:
            url = f"{url}?{urllib.parse.urlencode(params)}"
        return url

    def _open(
        self,
        method: str,
        path: str,
        *,
        body: bytes | None,
        headers: Mapping[str, str],
        params: Mapping[str, str] | None = None,
        timeout: float | None = None,
    ) -> tuple[Any, int, Mapping[str, str]]:
        request = urllib.request.Request(
            self._url(path, params),
            data=body,
            headers=dict(headers),
            method=method.upper(),
        )
        try:
            raw = self._opener.open(request, timeout=self.timeout if timeout is None else timeout)
            return raw, int(getattr(raw, "status", 200)), dict(raw.headers)
        except urllib.error.HTTPError as exc:  # 4xx/5xx：body 就是错误信封
            return exc, int(exc.code), dict(exc.headers or {})
        except urllib.error.URLError as exc:
            raise DshNetworkError(f"请求失败：{method} {path}（{exc.reason}）") from exc
        except TimeoutError as exc:
            raise DshNetworkError(f"请求超时：{method} {path}") from exc

    def _send(
        self,
        method: str,
        path: str,
        *,
        body: bytes | None,
        headers: Mapping[str, str],
        params: Mapping[str, str] | None = None,
    ) -> DshResponse:
        raw, status, resp_headers = self._open(method, path, body=body, headers=headers, params=params)
        try:
            payload = raw.read()
        finally:
            raw.close()
        return DshResponse(status=status, headers=resp_headers, body=payload or b"")
