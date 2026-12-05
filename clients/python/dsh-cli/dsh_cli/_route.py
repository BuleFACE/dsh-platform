"""平台 / 内部两条鉴权路的选路小件（B30-I23）。

`agent` / `plugin` / `preset` / `org config` 这几组命令原本各自判断"有没有本地登录
凭据"，重复了三份；这里收口成一个 `resolve()`，三条命令共用同一套优先级：

1. 本地有**未过期**平台凭据 → 平台令牌路（`auth="platform"`，Bearer 平台令牌）；
2. 否则给了 `--internal-token` / `$DSH_INTERNAL_TOKEN` → 内部令牌路（`auth="none"` +
   `X-Internal-Token` 头，不要求本地凭据，也不会去换平台令牌）；
3. 本地凭据已过期且没有内部令牌 → 仍交平台路（SDK 换令牌失败抛 `DshAuthError`，
   由各命令的请求层捕获转退出码 4，不再把栈抛给用户）；
4. 既没有可用凭据也没有内部令牌 → 退出码 4。

> 优先级说明：平台凭据优先于内部令牌。e2e 先 `dsh login` 落平台令牌，即便子进程环境
> 里带着 `DSH_INTERNAL_TOKEN`，已登录的命令也走平台面；内部令牌只作无平台令牌时的兜底。
"""

from __future__ import annotations

import argparse
import time
from typing import Any, Mapping

from dsh_sdk import DshClient

from . import credentials

EXIT_OK = 0
EXIT_USAGE = 2
EXIT_AUTH = 4


def base_url_of(args: argparse.Namespace) -> str:
    saved = credentials.load()
    return (args.base_url or (saved.base_url if saved else "") or "").strip()


def internal_token_of(args: argparse.Namespace) -> str | None:
    token = (getattr(args, "internal_token", None) or "").strip()
    return token or None


def client_of(args: argparse.Namespace, base_url: str) -> DshClient:
    saved = credentials.load()
    return DshClient(
        base_url,
        portal_token=saved.portal_token if saved else None,
        access_token=saved.access_token if saved else None,
        access_token_expires_at=saved.expires_at if saved else None,
        access_token_org_id=saved.org_id if saved else None,
        cookie_jar_path=credentials.cookie_path(),
        ca_bundle=args.ca_bundle,
        verify_tls=not getattr(args, "insecure", False),
        timeout=float(getattr(args, "timeout", 30.0)),
    )


def resolve(
    args: argparse.Namespace,
) -> dict[str, Any] | tuple[int, str]:
    """选路。

    返回 `{"kind": "platform"|"internal", "base_url", "saved", "headers"}`，
    或 `(退出码, 提示语)`。调用方先 `isinstance(resolved, int)` 判失败。
    """
    base_url = base_url_of(args)
    if base_url == "":
        return EXIT_USAGE, "缺少平台地址：先 `dsh login`，或给 --base-url / $DSH_BASE_URL。"

    saved = credentials.load()
    internal = internal_token_of(args)
    usable_platform = saved is not None and not saved.is_expired(time.time())

    if usable_platform:
        return {"kind": "platform", "base_url": base_url, "saved": saved, "headers": {}}

    if internal is not None:
        return {
            "kind": "internal",
            "base_url": base_url,
            "saved": saved,
            "headers": {"x-internal-token": internal},
        }

    if saved is not None:
        # 凭据已过期、又没有内部令牌兜底：交平台路，让 SDK 抛 DshAuthError，请求层兜底转 4。
        return {"kind": "platform", "base_url": base_url, "saved": saved, "headers": {}}

    return EXIT_AUTH, "未登录 / 没有可用凭据：给 --internal-token / $DSH_INTERNAL_TOKEN，或先 `dsh login`。"
