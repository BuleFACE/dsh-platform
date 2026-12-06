#!/usr/bin/env python3
"""B30-I15 · SDK 两轮跑批驱动（被 e2e-run.mjs 调用；也可独立单跑）。

职责边界：
- 第一轮（`--mode run`）：打开会话 → 提交一条 user turn → 逐行收 NDJSON 事件 → 收尾关会话。
- 第二轮（`--mode resume`）：带既有 `--session-id` 以 `resume=True` 重新打开同一会话 →
  再提交一条 turn → 收事件。用于校验上下文延续（回声 provider 应回带第一轮下发的标记词）。

协议口径（与 `clients/python/dsh-sdk/dsh_sdk/agents.py` 的 `Agent.run` 逐字对齐）：
- 会话打开：`POST /internal/sessions`，`metadata.agentPreset = <agentId>`；
- turn 回流：`POST /internal/sessions/<sid>/turns`，NDJSON 逐行解码，事件 dict 原样透传，
  不重映射类型、不发明新事件名；
- 内部面鉴权只认 `X-Internal-Token`。

事件类型白名单（B30-I43）：跟随 `packages/shared/src/engine/types.ts` 的 `EngineEvent`
联合闭集；桥原生行型（`status / thinking / text / final` 等）若回流到汇总层且不在此
闭集内，会计入 `unknownTypes`，属契约漂移，需回 types.ts 核对后再放开。

退出码：0 正常；2 用法 / 配置错误；4 鉴权或远端错误；5 事件流中断不可续。
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from typing import Any, Iterator, Mapping

# 允许通过 DSH_SDK_PATH 指向仓内 clients/python/dsh-sdk（未安装 wheel 的联调环境）。
_sdk_path = os.environ.get("DSH_SDK_PATH", "").strip()
if _sdk_path and _sdk_path not in sys.path:
    sys.path.insert(0, _sdk_path)

try:
    from dsh_sdk import DshClient, SessionsClient
    from dsh_sdk.errors import DshAuthError, DshHttpError, DshNetworkError
except ImportError as exc:  # pragma: no cover - 环境缺 SDK 时给出可读报错
    print(f"[sdk-round] 无法导入 dsh_sdk：{exc}；设置 $DSH_SDK_PATH 指向 clients/python/dsh-sdk，或先安装客户端包。", file=sys.stderr)
    sys.exit(2)

# 跟随 EngineEvent 闭集，改动需同步 types.ts。
# 取值逐字抄自 packages/shared/src/engine/types.ts 的 `EngineEvent` 联合（type 字段），
# 不从本表手打新增：types.ts 增删事件类型时，此处必须同步增删。
ALLOWED_EVENT_TYPES = {
    "session.opened",
    "stream.delta",
    "tool.call",
    "tool.result",
    "stream.done",
    "error",
    "session.closed",
}


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="DSH B30 e2e SDK 单轮 / 续接驱动")
    parser.add_argument("--mode", choices=("run", "resume"), required=True)
    parser.add_argument("--agent-id", required=True, help="服务账号 / 预设标识（metadata.agentPreset）")
    parser.add_argument("--session-id", help="resume 模式：要续接的既有会话 ID")
    parser.add_argument("--message", required=True, help="本轮 user 消息内容")
    parser.add_argument("--out", help="把本轮事件汇总 JSON 写到该路径（可选）")
    parser.add_argument("--base-url", default=os.environ.get("DSH_BASE_URL", ""), help="平台地址（缺省 $DSH_BASE_URL）")
    parser.add_argument("--internal-token", default=os.environ.get("DSH_INTERNAL_TOKEN", ""), help="内部令牌（缺省 $DSH_INTERNAL_TOKEN）")
    parser.add_argument("--model", default="dsh-default", help="模型路由标识（缺省 dsh-default）")
    parser.add_argument("--user-id", default=None, help="会话主体（缺省 agent:<agent-id>）")
    return parser.parse_args(argv)


def iter_ndjson(lines: Iterator[str]) -> Iterator[dict[str, Any]]:
    """逐行解 NDJSON：空行 / 心跳注释行跳过；非合法 JSON 抛 ValueError。"""
    for line in lines:
        text = (line or "").strip()
        if text == "" or text.startswith(":"):
            continue
        yield json.loads(text)


def collect_final(events: list[dict[str, Any]]) -> tuple[str, str | None]:
    """从收尾事件回填正文 / 结束原因：桥原生 `final` 与归一化 `stream.done` 都认。"""
    final_text = ""
    finish_reason: str | None = None
    for event in events:
        kind = str(event.get("type") or "")
        if kind not in ("final", "stream.done"):
            continue
        text = event.get("text")
        if isinstance(text, str) and text != "":
            final_text = text
        reason = event.get("finishReason")
        if reason is not None:
            finish_reason = str(reason)
    return final_text, finish_reason


def parse_history_count(events: list[dict[str, Any]], final_text: str) -> int | None:
    """从回声帧 / 收尾正文解析 `history=<n>` 计数；取不到返回 None。

    口径对齐 `packages/engine-bridge/driver/llm-echo.mjs`：history 取当前请求消息总数，
    写在回声文本里（`[dsh-echo] history=<n> echo: ...`）。
    """
    import re

    blob = final_text or ""
    for event in events:
        text = event.get("text")
        if isinstance(text, str):
            blob = f"{blob}\n{text}"
    match = re.search(r"history=(\d+)", blob)
    return int(match.group(1)) if match else None


def main(argv: list[str]) -> int:
    args = parse_args(argv)

    base_url = (args.base_url or "").strip()
    token = (args.internal_token or "").strip()
    if base_url == "":
        print("[sdk-round] 缺少平台地址：给 --base-url 或设 $DSH_BASE_URL。", file=sys.stderr)
        return 2
    if token == "":
        print("[sdk-round] 缺少内部令牌：给 --internal-token 或设 $DSH_INTERNAL_TOKEN。", file=sys.stderr)
        return 2
    if args.mode == "resume" and not args.session_id:
        print("[sdk-round] resume 模式必须给 --session-id。", file=sys.stderr)
        return 2

    principal = (args.user_id or "").strip() or f"agent:{args.agent_id}"
    client = DshClient(base_url)
    sessions = SessionsClient(client, internal_token=token)
    events: list[dict[str, Any]] = []
    session_id = ""

    try:
        if args.mode == "run":
            opened = sessions.open(
                user_id=principal,
                model=args.model,
                metadata={"agentPreset": args.agent_id},
            )
        else:
            opened = sessions.open(
                user_id=principal,
                session_id=args.session_id,
                resume=True,
                metadata={"agentPreset": args.agent_id},
            )
        session_id = str(opened.get("sessionId") or "")
        if session_id == "":
            print("[sdk-round] 会话打开响应缺少 sessionId。", file=sys.stderr)
            return 4

        stream = client.stream(
            "POST",
            f"/internal/sessions/{session_id}/turns",
            json_body={"messages": [{"role": "user", "content": args.message}]},
            auth="none",
            headers={"x-internal-token": token},
        )
        with stream:
            for event in iter_ndjson(stream.iter_lines()):
                events.append(event)
    except (DshHttpError, DshAuthError) as exc:
        print(f"[sdk-round] 远端 / 鉴权错误：{exc}", file=sys.stderr)
        return 4
    except DshNetworkError as exc:
        print(f"[sdk-round] 连不上平台：{exc}", file=sys.stderr)
        return 4
    except (ValueError, json.JSONDecodeError) as exc:
        print(f"[sdk-round] 事件流协议错误：{exc}", file=sys.stderr)
        return 5
    finally:
        # 收尾关会话失败不掩盖本轮主错误（会话回收由平台 TTL 兜底）。
        try:
            sessions.close(session_id, reason="e2e-round")
        except Exception:  # noqa: BLE001 - 旁路收尾，不阻断主流程
            pass

    type_counts: dict[str, int] = {}
    unknown_types: list[str] = []
    for event in events:
        kind = str(event.get("type") or "?")
        type_counts[kind] = type_counts.get(kind, 0) + 1
        if kind not in ALLOWED_EVENT_TYPES:
            unknown_types.append(kind)

    final_text, finish_reason = collect_final(events)
    history_count = parse_history_count(events, final_text)
    summary: dict[str, Any] = {
        "sessionId": session_id,
        "eventCount": len(events),
        "typeCounts": type_counts,
        "unknownTypes": sorted(set(unknown_types)),
        "finalText": final_text,
        "finishReason": finish_reason,
        "historyCount": history_count,
        "events": events,
    }

    if args.out:
        with open(args.out, "w", encoding="utf-8") as handle:
            json.dump(summary, handle, ensure_ascii=False, indent=2)

    # 末行打印紧凑 JSON，供编排脚本解析；事件本体不落 stdout 明文（避免令牌 / 长文刷屏）。
    public = {k: v for k, v in summary.items() if k != "events"}
    print(json.dumps(public, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
