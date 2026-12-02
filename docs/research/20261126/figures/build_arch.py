# -*- coding: utf-8 -*-
"""
DSH Agent DSH Agent · 主架构图生成器（v2 修订 · 遮挡裁切返修版）
口径文件: 图谱口径-组件对照表-20261127.md（v2，28 节点 / 18 箭头）
产出: 主架构图-2560x1600.html （再由 render.py 无头截图为 PNG）
程序化绘制：节点坐标 / 箭头 / 胶囊标签全部由本脚本计算，禁止文生图。
内置几何断言：胶囊/面板矩形不压卡片；卡内文本宽度与高度不溢出。
"""
import html
import math
import os
import sys

OUT_DIR = os.path.dirname(os.path.abspath(__file__))
HTML_PATH = os.path.join(OUT_DIR, "主架构图-2560x1600.html")

W, H = 2560, 1600

# ---------- 视觉规范（口径第四节） ----------
C_BG      = "#0B1F3A"
C_BAND    = "#12305C"
C_NODE    = "#0F2A4E"
C_BORDER  = "#3C6FA8"
C_TEXT    = "#FFFFFF"
C_YELLOW  = "#FFD400"
C_CYAN    = "#2DD4BF"
C_GRAY    = "#9AA7B8"
C_WHITE   = "#FFFFFF"
C_PURPLE  = "#A78BFA"
C_BLUE    = "#4E86C6"

# 条目: (nid, copy, x, y, w, h, title, body)
NODES = [
    # L1 交互与用户层
    ("P1", None, 48,   200, 776, 102, "P1　LibreChat 前端",
     "React 18.2 fork · 会话界面 / 市场页 / 管理页 / UI 插件宿主（插槽 + manifest 校验）"),
    ("P2", None, 860,  200, 776, 102, "P2　用户管理后端",
     "鉴权与用户 · 用户配置 · 白名单 · 审计 · custom endpoint（模型指向适配器）"),
    ("P3", None, 1672, 200, 776, 102, "P3　MongoDB",
     "消息 / thinking / tool_call / tool_result 全量 · 预设表 · 用户与会话配置"),

    # L2 左支 · 桌面侧（薄）
    ("O1", "L", 48,   408, 418, 72, "O1　引擎适配器",
     "facade；收敛 task、cwd、preset"),
    ("O2", "L", 480,  408, 418, 72, "O2　会话编排器",
     "起本机进程 · home 指本地目录 · 递 task"),
    ("O4", "L", 48,   488, 272, 70, "O4　四库网关",
     "ScopeContext 四端口"),
    ("O5", "L", 336,  488, 272, 70, "O5　任务中心",
     "安装 / 卸载 + 长任务"),
    ("O6", "L", 624,  488, 272, 70, "O6　MCP 准入",
     "session token · 工具交集"),

    # L2 右支 · 集群侧（厚）
    ("O1", "R", 1128, 402, 448, 72, "O1　引擎适配器",
     "facade；收敛 task、cwd、preset"),
    ("O2", "R", 1592, 402, 448, 72, "O2　会话编排器",
     "生命周期 · uid→home 映射 · 凭据下发"),
    ("O3", "R", 2056, 402, 448, 72, "O3　调度器",
     "暖池 ×8 + 会话 Pod；allocate / status"),
    ("O4", "R", 1128, 482, 448, 76, "O4　四库网关",
     "ScopeContext 四端口；层级合并 · 模板渲染"),
    ("O5", "R", 1592, 482, 448, 76, "O5　任务中心",
     "安装 / 更新 / 卸载 + 长任务；进度 · 重试"),
    ("O6", "R", 2056, 482, 448, 76, "O6　MCP 准入",
     "短期 session token · 三级工具交集 · 审计"),

    # L3 引擎执行层（两侧共用）
    ("E0", None, 144,  614, 480, 78, "E0　引擎实例（一 home 一进程）",
     "边界是 home；内存态易失 · 持久态在 home"),
    ("E1", None, 660,  614, 360, 78, "E1　薄驱动插件",
     "create / resume；presets.mount"),
    ("E2", None, 144,  700, 700, 92, "E2　dsh-base bundle",
     "内核行集合：agent / agent-loop / llm / mcp-client / session* / tools / system-prompt / fs / shell / sandbox / attachment / compaction"),
    ("E3", None, 870,  700, 420, 92, "E3　预设 realm",
     "registry + patch + 嵌套插件树"),
    ("E4", None, 1316, 700, 560, 92, "E4　插件运行时",
     "cordis loader；注册 pre-step、turn-stopping 钩子"),
    ("E5", None, 144,  796, 573, 76, "E5　agent loop",
     "派生消息序列 · 跑 step · 调 LLM · 工具循环 · 发事件"),
    ("E6", None, 737,  796, 573, 76, "E6　system-prompt 行",
     "persona / instructions / time-context / 拼装系统提示"),
    ("E7", None, 1330, 796, 573, 76, "E7　compaction",
     "窗口压缩 · 工具结果裁剪 · 图片外移"),
    ("E8", None, 1923, 796, 573, 76, "E8　tools 面",
     "工具注册与执行；MCP 工具经唯一入口 MCPHub"),
    ("E9", None, 144,  880, 573, 68, "E9　会话持久化",
     "JSONL + 投影 + SQLite 查询；冷读恢复（落 home）"),
    ("E10",None, 737,  880, 573, 68, "E10　凭据",
     ".credentials.yaml · chokidar 热重载 · 轮换不重启"),
    ("E11",None, 1330, 880, 573, 68, "E11　home 目录",
     "profile + sessions/ + 凭据；集群 PVC，桌面本地目录"),
    ("E12",None, 1923, 880, 573, 68, "E12　cwd / workspace",
     "cwd / workspace；集群 PVC 挂 /workspace；路径全局统一"),

    # L4 外部与旁路
    ("X1", None, 48,   1064, 400, 104, "X1　MCPHub",
     "云端 MCP 网关 · 唯一入口 · 权限 / 配额 / 审计（HTTP/WS）"),
    ("X2", None, 472,  1064, 380, 104, "X2　四库后端",
     "knowledge / rule / param / memory 四类 HTTP 服务"),
    ("X3", None, 876,  1064, 380, 104, "X3　内网市场服务",
     "静态 index.json + 图标 · O5 读索引 · 用户侧只读"),
    ("X4", None, 1280, 1064, 380, 104, "X4　Verdaccio",
     "npm 内网源；插件 tarball 来源"),
    ("X5", None, 1684, 1064, 380, 104, "X5　模型端点",
     "内网 LLM API；E5 流式调用"),
    ("X6", None, 2088, 1064, 420, 104, "X6　k3s + local-path + Harbor",
     "O3 经 API 建删 Pod；镜像来自 Harbor"),
]

RECTS = {}
for nid, copy, x, y, w, h, _, _ in NODES:
    RECTS.setdefault(nid, {})[copy] = (x, y, w, h)

def rect(nid, copy=None):
    d = RECTS[nid]
    return d[copy] if copy in d else next(iter(d.values()))

def anchor(nid, side, copy=None):
    x, y, w, h = rect(nid, copy)
    cx, cy = x + w / 2, y + h / 2
    return {"top": (cx, y), "bottom": (cx, y + h), "left": (x, cy), "right": (x + w, cy)}[side]

# ---------- 箭头表（18 条；A11 唯一虚线；分支子路径） ----------
ARROWS = [
    dict(id="A1", color=C_CYAN, dashed=False, double=False,
         label="HTTP（REST）+ SSE",
         pts=[anchor("P1", "top"), (436, 176), (1248, 176), anchor("P2", "top")],
         lp=(842, 176)),
    dict(id="A16", color=C_BLUE, dashed=False, double=True,
         label="MongoDB 驱动",
         pts=[anchor("P2", "top"), (1248, 160), (2060, 160), anchor("P3", "top")],
         lp=(1654, 168)),
    dict(id="A2", color=C_CYAN, dashed=False, double=False, dot=True,
         label="HTTP POST /v1/chat/completions + SSE",
         pts=[anchor("P2", "bottom"), (1248, 340), (1352, 340), anchor("O1", "top", "R")],
         lp=(1300, 338)),
    dict(id="A3", color=C_CYAN, dashed=False, double=False,
         label="进程内（桌面）/ HTTP（集群）",
         pts=[anchor("O1", "top", "R"), (1352, 384), (1816, 384), anchor("O2", "top", "R")],
         lp=(1584, 378)),
    dict(id="A4", color=C_CYAN, dashed=False, double=False,
         label="HTTP allocate / release / status",
         pts=[anchor("O2", "top", "R"), (1816, 384), (2280, 384), anchor("O3", "top", "R")],
         lp=(2048, 378)),
    dict(id="A5", color=C_CYAN, dashed=False, double=False,
         label="Pod Service / Endpoints",
         pts=[anchor("O3", "bottom", "R"), (2280, 566), (1816, 566), anchor("O2", "bottom", "R")],
         lp=(2048, 598)),
    dict(id="A6", color=C_YELLOW, dashed=False, double=False, width=5, dot=True,
         label="5 项交付：task 字符串 / sessionId / cwd / agentPreset / home 路径 + 凭据路径",
         pts=[anchor("O2", "left", "R"), (1560, 438), (1560, 572), (384, 572), anchor("E0", "top")],
         lp=(1000, 600)),
    dict(id="A7", color=C_GRAY, dashed=False, double=False, dot=True, rotate=True,
         label="文件写入 + chokidar",
         pts=[anchor("O2", "bottom", "L"), (904, 480), (904, 576), (28, 576), (28, 914), anchor("E11", "left")],
         lp=(20, 720)),
    dict(id="A8", color=C_GRAY, dashed=False, double=False, dot=True, rotate=True,
         label="文件 + pnpm",
         pts=[anchor("O2", "bottom", "L"), (924, 480), (924, 574), (52, 574), (52, 934), anchor("E11", "left")],
         lp=(56, 760)),
    dict(id="A9", color=C_PURPLE, dashed=False, double=False, dot=True, rotate=True,
         label="K8s API（HTTPS）",
         pts=[anchor("O3", "bottom", "R"), (2280, 576), (2500, 576), (2500, 1056), (2298, 1056), anchor("X6", "top")],
         lp=(2500, 700)),
    dict(id="A10", color=C_CYAN, dashed=False, double=False, dot=True, rotate=True,
         label="HTTP + JSON",
         pts=[anchor("O4", "bottom", "R"), (1352, 570), (340, 570), (340, 1070), (662, 1070), anchor("X2", "top")],
         lp=(92, 800)),
    dict(id="A11", color=C_CYAN, dashed=True, double=False,
         label="HTTP + JSON（ScopeContext）",
         pts=[anchor("E4", "bottom"), (1556, 650), (1180, 650), anchor("O4", "bottom", "R")],
         lp=(1300, 640)),
    dict(id="A11b", color=C_CYAN, dashed=True, double=False, label="",
         pts=[anchor("E8", "bottom"), (2169, 632), (1420, 632), anchor("O4", "bottom", "R")],
         lp=None),
    dict(id="A12", color=C_CYAN, dashed=False, double=False, dot=True,
         label="HTTP",
         pts=[anchor("O6", "bottom", "R"), (2280, 976), (340, 976), (340, 1070), (448, 1070), anchor("X1", "right")],
         lp=(2100, 971)),
    dict(id="A13", color=C_CYAN, dashed=False, double=False, dot=True,
         label="JSON-RPC 2.0 over HTTP/SSE（MCP）",
         pts=[anchor("E8", "bottom"), (2169, 976), (340, 976), (340, 1070), (662, 1070), anchor("X2", "top")],
         lp=(1500, 971)),
    dict(id="A14", color=C_GRAY, dashed=False, double=False, rotate=True, dot=True,
         label="文件 + CLI + HTTP",
         pts=[anchor("O5", "bottom", "R"), (1816, 612), (2470, 612), (2470, 914), anchor("E11", "right")],
         lp=(2470, 700)),
    dict(id="A14b", color=C_GRAY, dashed=False, double=False, label="", dot=True,
         pts=[(1850, 558), (1850, 624), (2440, 624), (2440, 1056), (1066, 1056), anchor("X3", "top")],
         lp=None),
    dict(id="A14c", color=C_GRAY, dashed=False, double=False, label="", dot=True,
         pts=[(1880, 558), (1880, 636), (2410, 636), (2410, 1056), (1470, 1056), anchor("X4", "top")],
         lp=None),
    dict(id="A15", color=C_CYAN, dashed=False, double=False, dot=True,
         label="HTTP(S) + SSE",
         pts=[anchor("E5", "bottom"), (390, 976), (1874, 976), (1874, 1064)],
         lp=(700, 971)),
    dict(id="A17", color=C_GRAY, dashed=False, double=False, label="文件 IO",
         pts=[anchor("E9", "bottom"), (390, 964), (2169, 964), anchor("E12", "bottom")],
         lp=(1100, 964)),
    dict(id="A17b", color=C_GRAY, dashed=False, double=False, label="", dot=True,
         pts=[(1576, 948), anchor("E11", "bottom")],
         lp=None),
    dict(id="A18", color=C_WHITE, dashed=False, double=True,
         label="进程内函数调用（非网络）",
         pts=[anchor("E1", "bottom"), (800, 694), (384, 694), anchor("E2", "top")],
         lp=(1180, 670)),
    dict(id="A18b", color=C_WHITE, dashed=False, double=True, label="",
         pts=[(384, 694), (1040, 694), anchor("E3", "top")],
         lp=None),
    dict(id="A18c", color=C_WHITE, dashed=False, double=True, label="",
         pts=[(1040, 694), (1556, 694), anchor("E4", "top")],
         lp=None),
]

# ---------- 几何断言 ----------
def text_w(s, fs=18):
    return sum(fs if ord(c) > 0x2E7F else fs * 0.55 for c in s)

def rects_overlap(a, b, pad=2):
    return not (a[0] + a[2] <= b[0] + pad or b[0] + b[2] <= a[0] + pad or
                a[1] + a[3] <= b[1] + pad or b[1] + b[3] <= a[1] + pad)

fail = []
CARD_RECTS = [(x, y, w, h, nid) for nid, _c, x, y, w, h, _, _ in NODES]

# 1) 卡内文本宽度 / 高度不溢出
for nid, _c, x, y, w, h, title, body in NODES:
    avail_w = w - 24
    lines = 1
    for seg in body.split("\n"):
        lines = max(lines, math.ceil(text_w(seg) / avail_w))
    need_h = 8 + 22 + 4 + lines * 24 + 8
    if need_h > h:
        fail.append(f"卡片 {nid} 正文溢出：需 {need_h}px，卡高 {h}px（{lines} 行）")
    if text_w(title, 22) > avail_w:
        fail.append(f"卡片 {nid} 标题超宽：{text_w(title,22):.0f} > {avail_w}")

# 2) 自由面板矩形（注记条 / 底栏三面板）不得压卡片
FREE_RECTS = [
    ("双入口注记条", (48, 1012, 2464, 30)),
    ("图例", (24, 1186, 420, 390)),
    ("引擎边界", (468, 1186, 1300, 390)),
    ("桌面形态", (1792, 1186, 744, 390)),
]
for name, fr in FREE_RECTS:
    for cr in CARD_RECTS:
        if rects_overlap(fr, cr[:4]):
            fail.append(f"面板「{name}」压卡片 {cr[4]}")

# 胶囊矩形在渲染阶段收集
CAPSULE_RECTS = []

def esc(s):
    return html.escape(s, quote=True)

svg_parts = []

def marker(color, name):
    return f'''<marker id="{name}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
  <path d="M 0 0 L 10 5 L 0 10 z" fill="{color}"/></marker>'''

svg_parts.append("<defs>")
for color, name in [(C_CYAN, "mc"), (C_GRAY, "mg"), (C_WHITE, "mw"), (C_PURPLE, "mp"),
                    (C_BLUE, "mb"), (C_YELLOW, "my")]:
    svg_parts.append(marker(color, name))
svg_parts.append("</defs>")

def marker_name(color):
    return {C_CYAN: "mc", C_GRAY: "mg", C_WHITE: "mw", C_PURPLE: "mp",
            C_BLUE: "mb", C_YELLOW: "my"}[color]

for a in ARROWS:
    pts = a["pts"]
    d = "M " + " L ".join(f"{x:.1f} {y:.1f}" for x, y in pts)
    mw = a.get("width", 3)
    dash = ' stroke-dasharray="10 7"' if a["dashed"] else ""
    mid = marker_name(a["color"])
    start = f'marker-start="url(#{mid})"' if a["double"] else ""
    svg_parts.append(
        f'<path d="{d}" fill="none" stroke="{a["color"]}" stroke-width="{mw}"{dash} '
        f'marker-end="url(#{mid})" {start} stroke-linejoin="round" stroke-linecap="round"/>'
    )
    if a.get("dot"):
        dx, dy = pts[-1]
        svg_parts.append(
            f'<circle cx="{dx:.1f}" cy="{dy:.1f}" r="5" fill="{a["color"]}" '
            f'stroke="{C_BG}" stroke-width="1.5"/>'
        )
    if a.get("label"):
        lx, ly = a["lp"]
        full = f"{a['id']} · {a['label']}"
        tw = text_w(a["label"], 18)
        tcol = C_YELLOW if a["color"] == C_YELLOW else C_TEXT
        border = C_YELLOW if a["color"] == C_YELLOW else C_BORDER
        if a.get("rotate"):
            bw = max(32, int(1.6 * 18))
            bh = tw + 20
            CAPSULE_RECTS.append((lx - bw / 2, ly - bh / 2, bw, bh, a["id"]))
            rx, ry = lx - bw / 2, ly - bh / 2
            svg_parts.append(
                f'<rect x="{rx:.1f}" y="{ry:.1f}" width="{bw}" height="{bh:.1f}" rx="16" '
                f'fill="{C_NODE}" stroke="{border}" stroke-width="1.5"/>'
            )
            svg_parts.append(
                f'<text x="{lx:.1f}" y="{ly:.1f}" text-anchor="middle" dominant-baseline="middle" '
                f'font-size="18" fill="{tcol}" font-family="Microsoft YaHei" '
                f'transform="rotate(-90 {lx:.1f} {ly:.1f})">{esc(full)}</text>'
            )
        else:
            is_a6 = a["id"] == "A6"
            bw, bh = tw + 20, 26 if is_a6 else 30
            cap_fill = C_BAND if is_a6 else C_NODE
            cap_sw = 2 if is_a6 else 1.5
            CAPSULE_RECTS.append((lx - bw / 2, ly - bh / 2, bw, bh, a["id"]))
            rx, ry = lx - bw / 2, ly - bh / 2
            svg_parts.append(
                f'<rect x="{rx:.1f}" y="{ry:.1f}" width="{bw:.1f}" height="{bh}" rx="15" '
                f'fill="{cap_fill}" stroke="{border}" stroke-width="{cap_sw}"/>'
            )
            svg_parts.append(
                f'<text x="{lx:.1f}" y="{ly+6:.1f}" text-anchor="middle" font-size="18" '
                f'fill="{tcol}" font-family="Microsoft YaHei">{esc(full)}</text>'
            )

# 3) 胶囊不得压卡片
for cr in CARD_RECTS:
    for cap in CAPSULE_RECTS:
        if rects_overlap(cr[:4], cap[:4]):
            fail.append(f"箭头胶囊 {cap[4]} 压卡片 {cr[4]}")

# 3b) 胶囊两两不得相叠
for i, ci in enumerate(CAPSULE_RECTS):
    for cj in CAPSULE_RECTS[i + 1:]:
        if rects_overlap(ci[:4], cj[:4]):
            fail.append(f"箭头胶囊 {ci[4]} 与 {cj[4]} 相叠")

# 3c) 层带矩形：卡片必须完整落在所属层带内；band-note 文本块同理
L2_NOTE = "两支职责相同 · 同一套代码：会话生命周期 / profile 物化与插件版本 / uid→home 映射 / 凭据下发 / patch 行下发"
BAND_RECTS = [
    ("L1", (24, 154, 2512, 156)),
    ("L2", (24, 322, 2512, 242)),
    ("L3", (120, 576, 2416, 430)),
    ("L4", (24, 1048, 2512, 138)),
]

def band_of(nid):
    if nid.startswith("P"): return "L1"
    if nid.startswith("O"): return "L2"
    if nid.startswith("E"): return "L3"
    return "L4"

def contained(inner, outer, pad=0):
    ix, iy, iw, ih = inner
    ox, oy, ow, oh = outer
    return (ix >= ox - pad and iy >= oy - pad and
            ix + iw <= ox + ow + pad and iy + ih <= oy + oh + pad)

BAND_BY_NAME = {n: r for n, r in BAND_RECTS}
for nid, _c, x, y, w, h, _, _ in NODES:
    b = BAND_BY_NAME[band_of(nid)]
    if not contained((x, y, w, h), b):
        fail.append(f"卡片 {nid} 未完整落在 {band_of(nid)} 层带内：{(x,y,w,h)} vs {b}")

# band-note 文本块（L2 右侧一行小字），估算矩形并断言落进 L2、不压卡片/胶囊
NOTE_RECTS = []
l2_note_w = text_w(L2_NOTE, 18)
NOTE_RECTS.append(("L2 职责注记", (2536 - 24 - l2_note_w, 336, l2_note_w, 24)))
for nm, nr in NOTE_RECTS:
    if not contained(nr, BAND_BY_NAME["L2"]):
        fail.append(f"band-note「{nm}」未落在 L2 层带内：{nr}")
    for cr in CARD_RECTS:
        if rects_overlap(nr, cr[:4]):
            fail.append(f"band-note「{nm}」压卡片 {cr[4]}")
    for cap in CAPSULE_RECTS:
        if rects_overlap(nr, cap[:4]):
            fail.append(f"band-note「{nm}」压胶囊 {cap[4]}")

# 3d) 自由面板（注记条）不得与层带边框相交（应处于层带之间的空档）
for name, fr in FREE_RECTS:
    for bn, br in BAND_RECTS:
        if rects_overlap(fr, br, pad=0):
            fail.append(f"面板「{name}」与 {bn} 层带边框相交：{fr} vs {br}")

# 3e) 层标题文本块矩形（供箭头/胶囊避让）
TITLE_RECTS = [
    ("L1 标题", (24, 162, text_w("L1 交互与用户层", 34), 40)),
    ("L2 标题", (24, 328, text_w("L2 会话编排层", 34), 40)),
    ("L3 标题", (136, 584, text_w("L3 引擎执行层", 28), 36)),
    ("L4 标题", (24, 1054, text_w("L4 外部与旁路", 34), 40)),
]

def seg_rect(p, q, thick):
    x1, y1 = p
    x2, y2 = q
    if abs(x1 - x2) < 0.5:
        return (x1 - thick, min(y1, y2), 2 * thick, abs(y2 - y1))
    return (min(x1, x2), y1 - thick, abs(x2 - x1), 2 * thick)

# 3f) 箭头线段 / 三角不得压层标题文本块
for a in ARROWS:
    thick = a.get("width", 3) / 2 + 1.5
    for p, q in zip(a["pts"], a["pts"][1:]):
        sr = seg_rect(p, q, thick)
        for tn, tr in TITLE_RECTS:
            if rects_overlap(sr, tr, pad=0):
                fail.append(f"箭头 {a['id']} 线段压 {tn}：{sr} vs {tr}")

# 3g) 胶囊不得跨层带边框：与层带相交就必须完整落在该层带内
for cap in CAPSULE_RECTS:
    for bn, br in BAND_RECTS:
        if rects_overlap(cap[:4], br, pad=0) and not contained(cap[:4], br, pad=2):
            fail.append(f"胶囊 {cap[4]} 跨 {bn} 层带边框：{cap[:4]} vs {br}")

# A6 旁注
svg_parts.append(
    f'<text x="1580" y="580" text-anchor="start" font-size="18" font-weight="bold" '
    f'fill="{C_YELLOW}" font-family="Microsoft YaHei">uid 不出 L2</text>'
)

svg_overlay = "\n".join(svg_parts)

node_html = []
for nid, copy, x, y, w, h, title, body in NODES:
    body_html = esc(body).replace("\n", "<br>")
    node_html.append(f'''
    <div class="node" style="left:{x}px;top:{y}px;width:{w}px;height:{h}px">
      <div class="nt">{esc(title)}</div>
      <div class="nb">{body_html}</div>
    </div>''')
nodes_html = "\n".join(node_html)

BOUNDARY = [
    "① 引擎不认识“用户”：只认识一个 home 目录 + 一份凭据文件 + 一个 cwd + 一个 task；uid→home 的映射是 L2 的事。",
    "② L2 → L3 只交付 5 项：task 字符串、sessionId、cwd、agentPreset、home 路径 + 凭据路径。",
    "③ 上下文由引擎自己长出来（派生消息序列 / 拼 system prompt / 压缩 / 调工具）；L2 若自己拼好上下文再喂进去，会绕过 system-prompt 插件与全部 agent/pre-step 钩子。",
    "④ 实例化边界是 home，不是用户：一个 home 同时只能被一个进程打开（SQLite 锁 / 凭据单文件 / workspaceRoot 均进程级）。",
    "⑤ 引擎内存态易失、持久态全在 home；任意挂同一 home 的实例都能接管该 home 的会话（JSONL 冷恢复）→ Pod 是 home 的无状态外壳。",
    "⑥ 集群 Pod 内挂载路径必须全局统一（realpath 是 workspace 唯一键）。",
]
boundary_html = "".join(f'<div class="bitem">{esc(t)}</div>' for t in BOUNDARY)

L2_NOTE = "两支职责相同 · 同一套代码：会话生命周期 / profile 物化与插件版本 / uid→home 映射 / 凭据下发 / patch 行下发"

HTML = f'''<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<style>
  * {{ margin:0; padding:0; box-sizing:border-box; }}
  html,body {{ width:{W}px; height:{H}px; overflow:hidden; background:{C_BG};
               font-family:"Microsoft YaHei","YaHei","SimHei",sans-serif; }}
  #stage {{ position:relative; width:{W}px; height:{H}px; background:{C_BG}; }}
  .title {{ position:absolute; left:32px; top:14px; font-size:56px; font-weight:bold; color:{C_TEXT}; }}
  .date  {{ position:absolute; right:32px; top:30px; font-size:26px; color:{C_YELLOW}; }}
  .banner {{ position:absolute; left:24px; top:88px; width:2512px; height:54px;
             background:{C_BAND}; border:2px solid {C_YELLOW}; border-radius:10px;
             display:flex; align-items:center; padding:0 24px; }}
  .banner .tag {{ color:{C_YELLOW}; font-size:20px; font-weight:bold; margin-right:18px; white-space:nowrap; }}
  .banner .txt {{ color:{C_YELLOW}; font-size:20px; font-weight:bold; }}
  .band {{ position:absolute; background:{C_BAND}; border:1px solid {C_BORDER}; border-radius:12px; }}
  .band-title {{ position:absolute; left:24px; font-size:34px; font-weight:bold; color:{C_YELLOW}; }}
  .band-note {{ position:absolute; right:24px; font-size:18px; color:{C_TEXT}; }}
  .side-box {{ position:absolute; background:{C_BAND}; border:1.5px solid {C_YELLOW}; border-radius:12px; }}
  .side-title {{ font-size:24px; font-weight:bold; color:{C_YELLOW}; }}
  .side-sub {{ font-size:18px; color:{C_TEXT}; margin-top:4px; }}
  .seam {{ position:absolute; background:{C_BG}; border-left:1px dashed {C_BORDER};
           display:flex; align-items:center; justify-content:center;
           font-size:18px; color:{C_TEXT}; text-align:center; line-height:1.4; }}
  .node {{ position:absolute; background:{C_NODE}; border:1.5px solid {C_BORDER}; border-radius:10px;
           padding:8px 12px; overflow:hidden; }}
  .nt {{ font-size:22px; font-weight:bold; color:{C_TEXT}; margin-bottom:4px; }}
  .nb {{ font-size:18px; color:{C_TEXT}; line-height:1.28; }}
  #overlay {{ position:absolute; left:0; top:0; width:{W}px; height:{H}px; pointer-events:none; }}
  .panel {{ position:absolute; background:{C_NODE}; border:1.5px solid {C_BORDER}; border-radius:12px; }}
  .panel-title {{ font-size:22px; font-weight:bold; color:{C_YELLOW}; margin-bottom:10px; }}
  .legend-row {{ display:flex; align-items:center; margin:4px 0; font-size:18px; color:{C_TEXT}; line-height:1.2; }}
  .swatch {{ width:46px; height:0; margin-right:14px; }}
  .bitem {{ font-size:18px; color:{C_TEXT}; line-height:1.4; margin:0 0 10px 0; }}
  .note-bar {{ position:absolute; background:{C_NODE}; border:1.5px solid {C_YELLOW}; border-radius:10px; padding:0 16px; display:flex; align-items:center; }}
  .note-title {{ font-size:18px; font-weight:bold; color:{C_YELLOW}; margin-bottom:4px; }}
  .note-body {{ font-size:15px; color:{C_TEXT}; line-height:1.35; }}
  .desk-box {{ background:{C_BG}; border:1.5px solid {C_BORDER}; border-radius:8px;
               display:flex; align-items:center; justify-content:center; text-align:center;
               font-size:18px; color:{C_TEXT}; padding:6px; }}
</style></head>
<body><div id="stage">

  <div class="title">DSH Agent DSH Agent · 总体架构（L1 用户 · L2 编排 · L3 引擎 · L4 旁路）</div>
  <div class="date">2026-11-27 口径 v2</div>

  <div class="banner">
    <span class="tag">数据流硬约束</span>
    <span class="txt">编排层只向引擎交付 5 项（task / sessionId / cwd / agentPreset / home + 凭据路径）；上下文组装全部发生在引擎内（agent loop / system-prompt 行 / compaction / tools）</span>
  </div>

  <!-- L1 -->
  <div class="band" style="left:24px;top:154px;width:2512px;height:156px"></div>
  <div class="band-title" style="top:162px">L1 交互与用户层</div>

  <!-- L2 左右两支（左薄右厚） -->
  <div class="band" style="left:24px;top:322px;width:2512px;height:242px;border:1px solid transparent"></div>
  <div class="band-title" style="top:328px">L2 会话编排层</div>
  <div class="band-note" style="top:336px">{esc(L2_NOTE)}</div>

  <div class="side-box" style="left:24px;top:372px;width:876px;height:192px">
    <div style="padding:10px 16px 0 16px">
      <div class="side-title">桌面侧会话编排</div>
      <div class="side-sub">进程内 · 与引擎同机 · 无 Pod / 无 Deployment</div>
    </div>
  </div>
  <div class="side-box" style="left:1104px;top:362px;width:1432px;height:202px">
    <div style="padding:10px 16px 0 16px">
      <div class="side-title">集群侧会话编排</div>
      <div class="side-sub">常驻 Deployment · 完全无状态 · 不挂用户卷</div>
    </div>
  </div>
  <div class="seam" style="left:900px;top:372px;width:204px;height:192px">同一套<br>代码</div>

  <!-- L3 -->
  <div class="band" style="left:120px;top:576px;width:2416px;height:430px;border:2px solid {C_BORDER}"></div>
  <div class="band-title" style="left:136px;top:584px;font-size:28px">L3 引擎执行层</div>

  <!-- L4 -->
  <div class="band" style="left:24px;top:1048px;width:2512px;height:138px"></div>
  <div class="band-title" style="top:1054px">L4 外部与旁路</div>

  {nodes_html}

  <svg id="overlay" viewBox="0 0 {W} {H}">{svg_overlay}</svg>

  <!-- 双入口注记条：置于叠加层之后，不透明底盖住穿过的走线；单行短注，不与卡片同高 -->
  <div class="note-bar" style="left:48px;top:1012px;width:2464px;height:30px">
    <div class="note-body" style="margin:0;font-size:13px;line-height:1.2;white-space:nowrap">双入口写 node_modules（必须串行化）：入口一 plugin-manager 自助装插件、hmr 重组不重启；入口二 L2 平台侧物化（首次开通 / 批量下发 / 版本回滚 / 离线导入 / 白名单拒绝），须在引擎启动前完成；同一份 node_modules，下发时引擎不得在写，自助时平台侧不得介入。</div>
  </div>

  <!-- 左下角图例 -->
  <div class="panel" style="left:24px;top:1186px;width:420px;height:390px;padding:16px 22px">
    <div class="panel-title">图例</div>
    <div class="legend-row"><svg width="46" height="10"><line x1="0" y1="5" x2="46" y2="5" stroke="{C_TEXT}" stroke-width="3"/></svg>实线：已接线且有契约</div>
    <div class="legend-row"><svg width="46" height="10"><line x1="0" y1="5" x2="46" y2="5" stroke="{C_TEXT}" stroke-width="3" stroke-dasharray="10 7"/></svg>虚线：口径已定但接线未完成（A11 为唯一虚线）</div>
    <div class="legend-row"><div class="swatch" style="border-top:3px solid {C_CYAN}"></div>HTTP + SSE / JSON</div>
    <div class="legend-row"><div class="swatch" style="border-top:3px solid {C_GRAY}"></div>文件 / CLI</div>
    <div class="legend-row"><div class="swatch" style="border-top:3px solid {C_WHITE}"></div>进程内函数调用</div>
    <div class="legend-row"><div class="swatch" style="border-top:3px solid {C_PURPLE}"></div>K8s API</div>
    <div class="legend-row"><div class="swatch" style="border-top:3px solid {C_BLUE}"></div>数据库驱动</div>
    <div class="legend-row"><div class="swatch" style="border-top:3px solid {C_YELLOW}"></div>黄色主箭头：L2 → L3 交付边界</div>
  </div>

  <!-- 引擎边界面板（黄色框线） -->
  <div class="panel" style="left:468px;top:1186px;width:1300px;height:390px;padding:16px 24px;border:2px solid {C_YELLOW}">
    <div class="panel-title">引擎边界</div>
    {boundary_html}
    <div class="bitem" style="color:{C_YELLOW};font-weight:bold;margin-top:6px">层界判据：必须在引擎启动之前完成的，归 L2；必须在推理过程中完成的，归 L3；需要跨实例全局视图的，归 L2。</div>
  </div>

  <!-- 右下角桌面形态短链路 -->
  <div class="panel" style="left:1792px;top:1186px;width:744px;height:390px;padding:16px 22px">
    <div class="panel-title">桌面形态：无 Pod，编排与引擎同机，home 退化为本地目录</div>
    <div style="display:flex;align-items:center;gap:16px;margin-top:30px">
      <div class="desk-box" style="width:150px;height:110px">门户<br>（L1）</div>
      <div style="color:{C_TEXT};font-size:24px">→</div>
      <div class="desk-box" style="width:190px;height:110px">编排<br>（L2，进程内）</div>
      <div style="color:{C_TEXT};font-size:24px">→</div>
      <div class="desk-box" style="width:150px;height:110px">引擎进程<br>（L3）</div>
      <div style="color:{C_TEXT};font-size:24px">→</div>
      <div class="desk-box" style="width:150px;height:110px">本地目录<br>（home / cwd）</div>
    </div>
  </div>

</div></body></html>'''

if fail:
    print("几何断言未通过：")
    for x in fail:
        print(" -", x)
    sys.exit(1)

with open(HTML_PATH, "w", encoding="utf-8") as f:
    f.write(HTML)

print("written:", HTML_PATH)
print("nodes:", len({n[0] for n in NODES}), "arrow paths:", len(ARROWS),
      "capsules:", len(CAPSULE_RECTS))
print("几何断言通过：胶囊/面板不压卡片，文本不溢出")
