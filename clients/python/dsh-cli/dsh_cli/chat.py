"""`dsh chat --agent <id> "…"`（B29-I54）：走 facade 的 OpenAI 兼容流。

口径（契约 §3.3-C3 / §4.1，**两套流不许混**）：

- 走 **facade** `POST {facade.basePath}/chat/completions`，`data: {chunk}\\n\\n` 到 `data: [DONE]`。
- **不走** AG-UI `/v1/sessions/:sid/agui/stream`（那条是会话观测面，只认 `X-Internal-Token`，
  帧里带 `id:`、支持 `Last-Event-ID`）。混用两套流是本批明令禁止的。
- **facade 不支持续传**：重发即新 turn。所以"断流重连"只能是——
  **一个字都还没输出过**才重发；已经吐过内容就别重试（否则用户看到的是两段回答拼在一起）。
- 思考/正文分层：facade chunk 上就是 `delta.reasoning_content` 与 `delta.content`。
  正文进 stdout（可管道），思考进 stderr（可丢、可单独看），再给 `--no-think` 一键静音。
- **`--agent` 走 `body.metadata.agentPreset`**（B29-I60fix 改）：引擎只认这条通道，
  `body.model` 仅落审计。别改成"把 agent 塞 model"——那只是审计里好看，引擎不选它。
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
from typing import Any, Iterable, Iterator, TextIO

from dsh_sdk import DshAuthError, DshClient, DshConfigError, DshHttpError, DshNetworkError

from . import credentials

EXIT_OK = 0
EXIT_USAGE = 2
EXIT_AUTH = 4
EXIT_STREAM = 5
"""流断了且不能自动续：内容已经吐出去一半（facade 无续传，重发即新 turn）。"""

DEFAULT_FACADE_BASE = "/v1"
"""契约 §3.1 表头：`facade.basePath` 默认 `/v1`。"""

STREAM_IDLE_TIMEOUT = 90.0
"""契约 §4.2：90s 无任何字节判死（服务端每 15s 有 `: keep-alive` 心跳）。"""

DONE = "[DONE]"


def add_arguments(parser: argparse.ArgumentParser, command: str) -> None:
    if command != "chat":
        return
    parser.add_argument(
        "--agent",
        default=None,
        help="agent 预设 ID：随 body.metadata.agentPreset 下发（body.model 只是审计用的名字）",
    )
    parser.add_argument("--api-key", default=os.environ.get("DSH_API_KEY"), help="门户访问密钥（$DSH_API_KEY）")
    parser.add_argument(
        "--facade-base",
        default=os.environ.get("DSH_FACADE_BASE") or DEFAULT_FACADE_BASE,
        help=f"facade 前缀（默认 {DEFAULT_FACADE_BASE}）",
    )
    parser.add_argument("--no-think", action="store_true", help="不显示思考过程（stdout 只有正文）")
    parser.add_argument(
        "--stream-timeout",
        type=float,
        default=STREAM_IDLE_TIMEOUT,
        help=f"多久没字节算流死了（默认 {STREAM_IDLE_TIMEOUT:.0f}s，契约 §4.2）",
    )
    parser.add_argument("message", nargs="*", help="要发的话；不给就从 stdin 读一行")


# ───────────────────────── SSE 解析 ─────────────────────────


def iter_sse_data(lines: Iterable[str]) -> Iterator[str]:
    """从 SSE 行里取 `data:` 负载。

    - `: keep-alive` 心跳 → 丢（契约 §4.2）
    - `id:` / `event:` → 丢（facade 不该有；真出现也不炸，**不猜语义**）
    - 空行是帧分隔，跳过
    """
    for line in lines:
        if not line or line.startswith(":"):
            continue
        if not line.startswith("data:"):
            continue
        yield line[len("data:") :].strip()


def _delta_text(delta: Any) -> tuple[str, str]:
    """(思考, 正文)。OpenAI chunk 的两种增量在这里分开，其它字段一律忽略。"""
    if not isinstance(delta, dict):
        return "", ""
    thinking = delta.get("reasoning_content") or delta.get("reasoning") or ""
    content = delta.get("content") or ""
    return (thinking if isinstance(thinking, str) else ""), (content if isinstance(content, str) else "")


class Renderer:
    """把思考写 stderr、正文写 stdout——两条流分开，管道里只有答案。

    `emitted` 决定断流能不能重发：只要吐过任何字符，就不能再来一次新 turn。
    """

    def __init__(self, out: TextIO, err: TextIO, *, show_thinking: bool = True) -> None:
        self.out = out
        self.err = err
        self.show_thinking = show_thinking
        self._thinking_started = False
        self._content_started = False
        self.thinking_chars = 0
        self.content_chars = 0

    @property
    def emitted(self) -> bool:
        return self.thinking_chars > 0 or self.content_chars > 0

    def thinking(self, text: str) -> None:
        if not text:
            return
        self.thinking_chars += len(text)
        if not self.show_thinking:
            return
        if not self._thinking_started:
            self.err.write("[思考] ")
            self._thinking_started = True
        self.err.write(text)
        self.err.flush()

    def content(self, text: str) -> None:
        if not text:
            return
        self.content_chars += len(text)
        if not self._content_started:
            if self._thinking_started and self.show_thinking:
                self.err.write("\n[回答] ")
                self.err.flush()
            self._content_started = True
        self.out.write(text)
        self.out.flush()

    def end(self) -> None:
        if self._content_started or self._thinking_started:
            self.out.write("\n")
            self.out.flush()


def consume_stream(lines: Iterable[str], renderer: Renderer) -> bool:
    """吃掉一条 SSE 流，返回是否收到了 `[DONE]`（没收到 = 断流）。"""
    for payload in iter_sse_data(lines):
        if payload == DONE:
            return True
        try:
            chunk = json.loads(payload)
        except ValueError:
            # 半截 JSON（断流最常见的样子）：当流坏掉，交给调用方判"能不能重发"
            return False
        choices = chunk.get("choices") if isinstance(chunk, dict) else None
        if not isinstance(choices, list) or not choices:
            continue  # 有的实现会先发一个只带 id/model 的空 chunk
        delta = choices[0].get("delta") if isinstance(choices[0], dict) else None
        thinking, content = _delta_text(delta)
        renderer.thinking(thinking)
        renderer.content(content)
    return False


# ───────────────────────── 组装请求 ─────────────────────────


def _prompt(args: argparse.Namespace) -> str | None:
    if args.message:
        return " ".join(args.message)
    if sys.stdin.isatty():
        return None
    data = sys.stdin.read()
    return data.strip() or None


def _completions_path(facade_base: str) -> str:
    base = (facade_base or DEFAULT_FACADE_BASE).strip().rstrip("/")
    if not base.startswith("/"):
        base = "/" + base
    return f"{base}/chat/completions"


def run_chat(args: argparse.Namespace) -> int:
    agent = (getattr(args, "agent", None) or "").strip()
    if agent == "":
        print(
            "缺少 --agent：用法 `dsh chat --agent <agentId> \"你的问题\"`（先用 `dsh whoami` 确认已登录）。",
            file=sys.stderr,
        )
        return EXIT_USAGE

    prompt = _prompt(args)
    if prompt is None:
        print('没有话可说：给一句 `dsh chat --agent <id> "你好"`，或从 stdin 管道喂进来。', file=sys.stderr)
        return EXIT_USAGE

    creds = credentials.load()
    base_url = (args.base_url or (creds.base_url if creds else "") or "").strip()
    if base_url == "":
        print("缺少平台地址：先 `dsh login`，或给 --base-url / $DSH_BASE_URL。", file=sys.stderr)
        return EXIT_USAGE

    api_key = (getattr(args, "api_key", None) or "").strip()
    renderer = Renderer(sys.stdout, sys.stderr, show_thinking=not getattr(args, "no_think", False))

    body = {
        # 仅审计：facade 把 `model` 原样落 session.open 审计（`facade.controller.ts` →
        # `session.service.ts`），引擎侧**不看**它——`model` 不等于选中的 agent。
        "model": agent,
        # 选 agent 的唯一通道：`engine/dsh-bridge.adapter.ts` 只读 `request.metadata.agentPreset`
        # （其次回落部署级 `agentPresetDefault`）。所以 agent 必须走 metadata。
        # 现状提醒：facade 目前只把 `metadata: {requestId}` 传给 `sessions.open`，
        # `body.metadata` 尚未透传（B30 一行修复）；本 CLI 先按最终口径发，
        # 修好后无需再动客户端。留着的 `model` 让审计能看出"这次我想用谁"。
        "metadata": {"agentPreset": agent},
        "messages": [{"role": "user", "content": prompt}],
        "stream": True,
    }
    path = _completions_path(getattr(args, "facade_base", DEFAULT_FACADE_BASE))
    stream_timeout = float(getattr(args, "stream_timeout", STREAM_IDLE_TIMEOUT))

    if api_key:
        # shadow 档（B29 发布值）：Authorization 里必须是门户访问密钥，平台令牌只判不拦。
        client = DshClient(
            base_url,
            cookie_jar_path=credentials.cookie_path(),
            ca_bundle=args.ca_bundle,
            verify_tls=not getattr(args, "insecure", False),
            timeout=float(getattr(args, "timeout", 30.0)),
        )
        auth_kind = "api-key"
        extra_headers = {"authorization": f"Bearer {api_key}"}
        auth_mode = "none"
    else:
        # enforce 档：只认平台令牌。没有密钥时按这条路走，并明说是哪一档。
        if creds is None:
            print(f"未登录（{credentials.credentials_path()} 不存在）：先跑 `dsh login`。", file=sys.stderr)
            return EXIT_AUTH
        client = DshClient(
            base_url,
            portal_token=creds.portal_token,
            cookie_jar_path=credentials.cookie_path(),
            ca_bundle=args.ca_bundle,
            verify_tls=not getattr(args, "insecure", False),
            timeout=float(getattr(args, "timeout", 30.0)),
        )
        auth_kind = "platform-token"
        extra_headers = {}
        auth_mode = "platform"
        print(
            "提示：未提供 --api-key / $DSH_API_KEY，按平台令牌发请求（enforce 档）；shadow 档需要门户访问密钥。",
            file=sys.stderr,
        )

    attempts = 2  # 首轮 + 一个字都没输出过时的一次重发
    for attempt in range(1, attempts + 1):
        try:
            stream = client.stream(
                "POST",
                path,
                json_body=body,
                auth=auth_mode,
                headers=extra_headers,
                timeout=stream_timeout,
            )
        except DshHttpError as exc:
            if exc.status == 401:
                print(f"鉴权失败（{exc.code}）：{exc.message}", file=sys.stderr)
                return EXIT_AUTH
            print(f"facade 拒绝：{exc}", file=sys.stderr)
            return EXIT_USAGE
        except DshAuthError as exc:
            print(f"换令牌失败：{exc}", file=sys.stderr)
            return EXIT_AUTH
        except DshConfigError as exc:
            print(f"配置有误：{exc}", file=sys.stderr)
            return EXIT_USAGE
        except DshNetworkError as exc:
            print(f"连不上平台（{base_url}）：{exc}", file=sys.stderr)
            return EXIT_STREAM if renderer.emitted else EXIT_AUTH

        completed = False
        broken: str | None = None
        with stream:
            try:
                completed = consume_stream(stream.iter_lines(), renderer)
            except (TimeoutError, OSError) as exc:  # 半路断 / 90s 无字节
                broken = f"{type(exc).__name__}: {exc}" if str(exc) else type(exc).__name__
            except DshNetworkError as exc:
                broken = str(exc)

        if completed:
            renderer.end()
            if attempt > 1:
                print(f"（第 {attempt} 次连接正常收完）", file=sys.stderr)
            return EXIT_OK

        # 没收到 [DONE]：要么断流，要么静默 EOF
        if renderer.emitted:
            renderer.end()
            detail = f"（{broken}）" if broken else "（连接被对端关闭，未收到 [DONE]）"
            print(
                f"流中断{detail}。facade 不支持续传，重发就是一问新的 turn（契约 §4.1），"
                f"已输出 {renderer.content_chars} 字正文 / {renderer.thinking_chars} 字思考。"
                "要重来请重跑命令。",
                file=sys.stderr,
            )
            return EXIT_STREAM

        if attempt == attempts:
            print(
                f"流没能建立：连上但没收到任何内容{('（' + broken + '）') if broken else ''}，重发 {attempts - 1} 次仍失败。",
                file=sys.stderr,
            )
            return EXIT_STREAM

        print(f"还没输出任何内容就断了（尝试 {attempt}/{attempts}），重发一次…", file=sys.stderr)

    return EXIT_STREAM  # pragma: no cover - 循环里已经 return


if __name__ == "__main__":  # pragma: no cover
    sys.exit(EXIT_USAGE)
