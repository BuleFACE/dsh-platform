"""`dsh login` / `dsh whoami` / `dsh logout`（B29-I53）。

三条命令只做一件事：**把门户凭据换成平台凭据，并如实告诉人"现在是谁、还能用多久"**。

契约要点（`docs/contracts/b29-api-v1.md`）：

- §2.3 登录 = 门户 accessToken 直接换：`POST /v1/auth/exchange`，`Authorization: Bearer <portal>`，无 body。
- §3.1-A1 响应 `{accessToken, tokenType, expiresIn, orgId, roles, scope}`；错误 `401 UNAUTHORIZED`
  / `403 ORG_MISMATCH` / `409 ORG_AMBIGUOUS`（多组织必须带 `?org=`，**不猜**）。
- §2.2 没有 refresh token：所谓"续期"就是**再换一次**，所以 `whoami --refresh` 走同一个端点。
"""

from __future__ import annotations

import argparse
import getpass
import os
import sys
import time
from typing import Any

from dsh_sdk import DshAuthError, DshClient, DshConfigError, DshHttpError, DshNetworkError

from . import credentials
from .credentials import Credentials

EXIT_OK = 0
EXIT_USAGE = 2
EXIT_AUTH = 4
"""认证失败：令牌无效 / 不在任何组织 / 未登录。与"命令未落地"的 3、"参数错"的 2 区分。"""

EXCHANGE_PATH = "/v1/auth/exchange"


def add_arguments(parser: argparse.ArgumentParser, command: str) -> None:
    """命令专属参数（由 `__main__` 的钩子调用，入口文件不必为每条命令回头改）。"""
    if command == "login":
        parser.add_argument(
            "--portal-token",
            default=os.environ.get("DSH_PORTAL_TOKEN"),
            help="门户 accessToken（默认取 $DSH_PORTAL_TOKEN；都没有就交互式输入，不回显）",
        )
        parser.add_argument(
            "--org",
            default=os.environ.get("DSH_ORG"),
            help="组织 ID（一个账号命中多个组织时必须给，否则服务端 409）",
        )
    elif command == "whoami":
        parser.add_argument(
            "--refresh",
            action="store_true",
            help="顺手换一次新令牌（令牌快过期或已过期时用）；默认只读展示，不改本地凭据",
        )


# ───────────────────────── 公共小件 ─────────────────────────


def _fail(message: str, code: int) -> int:
    print(message, file=sys.stderr)
    return code


def _client(
    args: argparse.Namespace, base_url: str, *, portal_token: str | None = None
) -> DshClient:
    return DshClient(
        base_url,
        portal_token=portal_token,
        cookie_jar_path=credentials.cookie_path(),
        ca_bundle=args.ca_bundle,
        verify_tls=not getattr(args, "insecure", False),
        timeout=float(getattr(args, "timeout", 30.0)),
    )


def _read_portal_token(given: str | None) -> str | None:
    """令牌来源优先级：命令行/环境变量 → 交互式输入（不回显）。空串一律当没给。"""
    if given and given.strip():
        return given.strip()
    if not sys.stdin.isatty():
        return None
    try:
        typed = getpass.getpass("门户 accessToken（输入不回显）：")
    except (EOFError, KeyboardInterrupt):  # pragma: no cover - 人按了 Ctrl-C
        return None
    return typed.strip() or None


def _header(headers: Any, name: str) -> str | None:
    """大小写不敏感地取头（`http.client` 保留服务端原始大小写）。"""
    target = name.lower()
    for key, value in dict(headers or {}).items():
        if str(key).lower() == target:
            return str(value)
    return None


def _exchange(client: DshClient, *, org: str | None) -> dict[str, Any]:
    """直接打 exchange 并返回响应体。

    **不用 `DshClient.refresh()`**：那条路没有 `?org=` 参数（契约要求多组织显式指定），
    login 必须在 409 时能带上组织再来一次。这里走 `request(auth="portal")`，
    401/403/409 由 SDK 抛 `DshHttpError`（信封已解析，`code` 可读）。
    """
    response = client.request(
        "POST",
        EXCHANGE_PATH,
        auth="portal",
        params={"org": org} if org else None,
    )
    payload = response.json() or {}
    if not isinstance(payload.get("accessToken"), str):
        raise DshAuthError("换令牌响应缺少 accessToken（契约 §3.1-A1）")

    # 门户会话轮换：响应体/头里带新门户令牌就立刻换掉，登录结束要落盘
    # （`DshClient.refresh()` 里有同一段逻辑，但那条路不接受 `?org=`，所以这里重一遍）
    rotated = payload.get("portalToken") or _header(response.headers, "x-dsh-portal-token")
    if isinstance(rotated, str) and rotated.strip():
        client.set_portal_token(rotated.strip())
    return payload


def _credentials_from_payload(
    payload: dict[str, Any],
    *,
    base_url: str,
    portal_token: str,
) -> Credentials:
    now = time.time()
    return Credentials(
        base_url=base_url,
        portal_token=portal_token,
        access_token=str(payload["accessToken"]),
        org_id=payload.get("orgId"),
        roles=[str(r) for r in (payload.get("roles") or [])],
        scope=[str(s) for s in (payload.get("scope") or [])],
        expires_at=now + float(payload.get("expiresIn") or 3600),
        saved_at=now,
    )


def _explain_http_error(exc: DshHttpError, *, org: str | None) -> str:
    """把契约 §3.1-A1 的三个错误讲成人话（不把 `HTTP 403 ORG_MISMATCH` 直接甩给用户）。"""
    if exc.status == 401:
        return "门户令牌无效或已过期：重新从门户取一枚 accessToken 再来（有效期上限见契约 §2.3）。"
    if exc.status == 403 and exc.code == "ORG_MISMATCH":
        return "这个账号不在任何组织的 members 里：先让 owner 把你加进 org_config.members。"
    if exc.status == 409 and exc.code == "ORG_AMBIGUOUS":
        suffix = f"（当前给的是 --org {org}）" if org else ""
        return f"这个账号命中多个组织，必须用 --org <orgId> 明确指定{suffix}。"
    return f"换令牌失败：{exc}"


def _fmt_time(epoch: float) -> str:
    return time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(epoch))


def _fmt_remaining(epoch: float, now: float | None = None) -> str:
    left = epoch - (time.time() if now is None else now)
    if left <= 0:
        return "已过期"
    minutes = int(left // 60)
    if minutes >= 60:
        return f"还剩 {minutes // 60} 小时 {minutes % 60} 分"
    return f"还剩 {minutes} 分"


# ───────────────────────── login ─────────────────────────


def run_login(args: argparse.Namespace) -> int:
    base_url = (args.base_url or "").strip()
    if base_url == "":
        existing = credentials.load()
        base_url = (existing.base_url if existing else "") or ""
    if base_url == "":
        return _fail("缺少平台地址：给 --base-url https://dsh.example.com 或设 $DSH_BASE_URL。", EXIT_USAGE)

    portal_token = _read_portal_token(getattr(args, "portal_token", None))
    if portal_token is None:
        return _fail(
            "缺少门户令牌：给 --portal-token、设 $DSH_PORTAL_TOKEN，或在终端里交互输入。",
            EXIT_USAGE,
        )

    org = (getattr(args, "org", None) or "").strip() or None

    client = _client(args, base_url, portal_token=portal_token)
    try:
        payload = _exchange(client, org=org)
    except DshHttpError as exc:
        return _fail(_explain_http_error(exc, org=org), EXIT_AUTH)
    except DshNetworkError as exc:
        return _fail(f"连不上平台（{base_url}）：{exc}", EXIT_AUTH)
    except DshConfigError as exc:
        return _fail(f"配置有误：{exc}", EXIT_USAGE)
    except DshAuthError as exc:
        return _fail(f"换令牌失败：{exc}", EXIT_AUTH)
    finally:
        client.close()  # cookie 落地：门户会话轮换后不写盘，下次进程就是死会话

    creds = _credentials_from_payload(
        payload,
        base_url=client.base_url,
        portal_token=client.portal_token or portal_token,  # 门户轮换了就存新的
    )
    path = credentials.save(creds)

    roles = "/".join(creds.roles) or "-"
    print(f"已登录：org={creds.org_id or '-'}  roles={roles}")
    print(f"令牌过期：{_fmt_time(creds.expires_at)}（{_fmt_remaining(creds.expires_at)}）")
    print(f"凭据文件：{path}")
    return EXIT_OK


# ───────────────────────── whoami ─────────────────────────


def _print_identity(creds: Credentials) -> None:
    print(f"平台地址：{creds.base_url}")
    print(f"组织：{creds.org_id or '-'}")
    print(f"角色：{'/'.join(creds.roles) or '-'}")
    if creds.scope:
        print(f"权限：{' '.join(creds.scope)}")
    print(f"令牌过期：{_fmt_time(creds.expires_at)}（{_fmt_remaining(creds.expires_at)}）")


def run_whoami(args: argparse.Namespace) -> int:
    creds = credentials.load()
    if creds is None:
        return _fail(
            f"未登录（{credentials.credentials_path()} 不存在或读不出来）：先跑 `dsh login`。",
            EXIT_AUTH,
        )

    refresh = bool(getattr(args, "refresh", False))
    if refresh:
        portal = creds.portal_token
        if not portal:
            return _fail("本地凭据里没有门户令牌，没法续期：重新 `dsh login`。", EXIT_AUTH)
        client = _client(args, creds.base_url, portal_token=portal)
        try:
            payload = _exchange(client, org=creds.org_id)
        except DshHttpError as exc:
            return _fail(_explain_http_error(exc, org=creds.org_id), EXIT_AUTH)
        except DshNetworkError as exc:
            return _fail(f"连不上平台（{creds.base_url}）：{exc}", EXIT_AUTH)
        except DshConfigError as exc:
            return _fail(f"配置有误：{exc}", EXIT_USAGE)
        except DshAuthError as exc:
            return _fail(f"换令牌失败：{exc}", EXIT_AUTH)
        finally:
            client.close()
        creds = _credentials_from_payload(
            payload,
            base_url=client.base_url,
            portal_token=client.portal_token or portal,
        )
        credentials.save(creds)

    _print_identity(creds)
    if creds.is_expired(time.time()) and not refresh:
        print("（令牌已过期：跑 dsh whoami --refresh 续期，或 dsh login 重新登录）", file=sys.stderr)
    return EXIT_OK


# ───────────────────────── logout ─────────────────────────


def run_logout(args: argparse.Namespace) -> int:
    had_creds = credentials.delete()
    cookie = credentials.cookie_path()
    had_cookie = False
    if cookie.exists():
        try:
            cookie.unlink()
            had_cookie = True
        except OSError as exc:  # pragma: no cover - 文件被占用
            return _fail(f"凭据已清，但 cookie 删不掉（{cookie}）：{exc}", EXIT_AUTH)
    if had_creds or had_cookie:
        print(f"已清除本地凭据：{credentials.dsh_home()}")
    else:
        print(f"本来就没有凭据：{credentials.dsh_home()} 是干净的")
    return EXIT_OK
