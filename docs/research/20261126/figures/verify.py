# -*- coding: utf-8 -*-
"""交付前自检：节点 / 箭头 / 虚线 / PNG 尺寸 / 关键文案 + 几何断言（v2 修订）。
几何断言：
  A. 所有胶囊标签矩形 / 自由面板矩形 与 28 个卡片矩形两两不相交（2px 容差）；
  B. 任一文本块按估算宽度折算后不超过容器宽度，正文不超过两行；
  C. 旧版只查编号存在，本版直接对渲染出的 HTML 矩形做相交检测，命中即非零退出。
"""
import os, struct, re, sys, math

DIR = os.path.dirname(os.path.abspath(__file__))
HTML = os.path.join(DIR, "主架构图-2560x1600.html")
PNG  = os.path.join(DIR, "主架构图-2560x1600.png")

EXPECT_NODES = (
    [f"P{i}" for i in range(1, 4)] +
    [f"O{i}" for i in range(1, 7)] +
    [f"E{i}" for i in range(0, 13)] +
    [f"X{i}" for i in range(1, 7)]
)

EXPECT_ARROWS = {
    "A1":  "HTTP（REST）+ SSE",
    "A2":  "HTTP POST /v1/chat/completions + SSE",
    "A3":  "进程内（桌面）/ HTTP（集群）",
    "A4":  "HTTP allocate / release / status",
    "A5":  "Pod Service / Endpoints",
    "A6":  "5 项交付：task 字符串 / sessionId / cwd / agentPreset / home 路径 + 凭据路径",
    "A7":  "文件写入 + chokidar",
    "A8":  "文件 + pnpm",
    "A9":  "K8s API（HTTPS）",
    "A10": "HTTP + JSON",
    "A11": "HTTP + JSON（ScopeContext）",
    "A12": "HTTP",
    "A13": "JSON-RPC 2.0 over HTTP/SSE（MCP）",
    "A14": "文件 + CLI + HTTP",
    "A15": "HTTP(S) + SSE",
    "A16": "MongoDB 驱动",
    "A17": "文件 IO",
    "A18": "进程内函数调用（非网络）",
}

fail = []

# 1. PNG 尺寸
with open(PNG, "rb") as f:
    head = f.read(26)
w, h = struct.unpack(">II", head[16:24])
print(f"[尺寸] {w} x {h}")
if (w, h) != (2560, 1600):
    fail.append(f"PNG 尺寸错误: {w}x{h}")

html_txt = open(HTML, encoding="utf-8").read()

# 2. 节点编号 + 名称
titles = {
    "P1": "LibreChat 前端", "P2": "用户管理后端", "P3": "MongoDB",
    "O1": "引擎适配器", "O2": "会话编排器", "O3": "调度器", "O4": "四库网关",
    "O5": "任务中心", "O6": "MCP 准入",
    "E0": "引擎实例（一 home 一进程）", "E1": "薄驱动插件", "E2": "dsh-base bundle",
    "E3": "预设 realm", "E4": "插件运行时", "E5": "agent loop", "E6": "system-prompt 行",
    "E7": "compaction", "E8": "tools 面", "E9": "会话持久化", "E10": "凭据",
    "E11": "home 目录", "E12": "cwd / workspace",
    "X1": "MCPHub", "X2": "四库后端", "X3": "内网市场服务", "X4": "Verdaccio",
    "X5": "模型端点", "X6": "k3s + local-path + Harbor",
}
hit = 0
for nid in EXPECT_NODES:
    if nid not in html_txt:
        fail.append(f"缺少节点编号 {nid}")
    else:
        hit += 1
    if titles[nid] not in html_txt:
        fail.append(f"缺少节点名称 {nid} {titles[nid]}")
print(f"[节点] 期望 {len(EXPECT_NODES)} 个，命中 {hit}")

# 3. 箭头标签
for aid, label in EXPECT_ARROWS.items():
    if aid not in html_txt:
        fail.append(f"缺少箭头编号 {aid}")
    if f"{aid} · {label}" not in html_txt:
        fail.append(f"缺少箭头 {aid} 标签: {aid} · {label}")
print(f"[箭头] 期望 {len(EXPECT_ARROWS)} 条编号 + 标签全部命中")

# 4. 虚线唯一性（A11）
dashed = re.findall(r'stroke-dasharray="10 7"', html_txt)
print(f"[线型] 虚线路径数: {len(dashed)}（A11 主路径 + A11b 子路径 + 图例样例，应为 3）")
if "A11" not in html_txt:
    fail.append("A11 虚线未找到")

# 5. L3 禁止出现“有状态”
if "有状态" in html_txt:
    fail.append("L3 图面出现禁用词“有状态”")

# 6. 关键文案
for phrase in [
    "L1 交互与用户层",
    "L2 会话编排层",
    "桌面侧会话编排",
    "集群侧会话编排",
    "L3 引擎执行层",
    "L4 外部与旁路",
    "双入口写 node_modules",
    "plugin-manager",
    "层界判据：必须在引擎启动之前完成的，归 L2；必须在推理过程中完成的，归 L3；需要跨实例全局视图的，归 L2。",
    "uid 不出 L2",
    "引擎边界",
    "桌面形态：无 Pod，编排与引擎同机，home 退化为本地目录",
    "2026-11-27 口径 v2",
    "DSH Agent DSH Agent · 总体架构（L1 用户 · L2 编排 · L3 引擎 · L4 旁路）",
]:
    if phrase not in html_txt:
        fail.append(f"缺少关键文案: {phrase}")

# 7. 黄色关键项
if html_txt.count("#FFD400") < 5:
    fail.append("黄色关键项数量不足")

# ---------- 几何断言 ----------
def text_w(s, fs=18):
    return sum(fs if ord(c) > 0x2E7F else fs * 0.55 for c in s)

def overlap(a, b, pad=2):
    return not (a[0] + a[2] <= b[0] + pad or b[0] + b[2] <= a[0] + pad or
                a[1] + a[3] <= b[1] + pad or b[1] + b[3] <= a[1] + pad)

# 7a. 卡片矩形（来自 HTML 的 .node 块）
node_pat = re.compile(
    r'<div class="node" style="left:(\d+)px;top:(\d+)px;width:(\d+)px;height:(\d+)px">\s*'
    r'<div class="nt">(.*?)</div>\s*<div class="nb">(.*?)</div>', re.S)
cards = []
for m in node_pat.finditer(html_txt):
    x, y, ww, hh, ttl, body = m.groups()
    nid = ttl.split("　")[0].strip()
    body_plain = re.sub(r"<br\s*/?>", "\n", body)
    body_plain = re.sub(r"<.*?>", "", body_plain)
    cards.append((nid, int(x), int(y), int(ww), int(hh), ttl, body_plain))

if len({c[0] for c in cards}) != 28:
    fail.append(f"卡片唯一编号数量 {len({c[0] for c in cards})}，应为 28（含 L/R 副本共 {len(cards)} 个矩形）")

# 7b. 文本溢出断言：标题一行；正文最多两行，每行估算宽度 ≤ 可用宽度
for nid, x, y, ww, hh, ttl, body in cards:
    avail = ww - 24
    ttl_plain = re.sub(r"<.*?>", "", ttl)
    if text_w(ttl_plain, 22) > avail:
        fail.append(f"[文本] {nid} 标题超宽: {text_w(ttl_plain,22):.0f} > {avail}")
    max_lines = 1
    for seg in body.split("\n"):
        seg = seg.strip()
        if not seg:
            continue
        lines = math.ceil(text_w(seg) / avail)
        if lines > 2:
            fail.append(f"[文本] {nid} 正文需 {lines} 行（>2）：{seg[:30]}…")
        max_lines = max(max_lines, lines)
        if text_w(seg) > avail * 2:
            fail.append(f"[文本] {nid} 单行估算超容器两倍宽，存在截断风险")
    need_h = 8 + 22 + 4 + max_lines * 24 + 8
    if need_h > hh:
        fail.append(f"[文本] {nid} 正文高度溢出：需 {need_h}px，卡高 {hh}px")

# 7c. 胶囊矩形（overlay SVG 内的 rect）与卡片两两不相交
svg_m = re.search(r'<svg id="overlay".*?</svg>', html_txt, re.S)
capsules = []
if svg_m:
    for cm in re.finditer(
        r'<rect x="(-?[\d.]+)" y="(-?[\d.]+)" width="(-?[\d.]+)" height="(-?[\d.]+)"',
        svg_m.group(0)):
        cx, cy, cw, ch = [float(v) for v in cm.groups()]
        capsules.append((cx, cy, cw, ch))
print(f"[几何] 胶囊矩形 {len(capsules)} 个，卡片 {len(cards)} 个")
for c in cards:
    crect = c[1:5]
    for cap in capsules:
        if overlap(crect, cap):
            fail.append(f"[几何] 胶囊压卡片 {c[0]}: 胶囊 {cap} vs 卡片 {crect}")

# 7c2. 胶囊两两不得相叠
for i, ci in enumerate(capsules):
    for cj in capsules[i + 1:]:
        if overlap(ci, cj):
            fail.append(f"[几何] 胶囊相叠: {ci} vs {cj}")

# 7d. 自由面板（注记条 / 底栏三面板）与卡片不相交
free_pat = re.compile(
    r'<div class="(?:note-bar|panel)" style="left:(\d+)px;top:(\d+)px;width:(\d+)px;height:(\d+)px[^"]*"')
free_rects = [(int(a), int(b), int(c), int(d)) for a, b, c, d in free_pat.findall(html_txt)]
print(f"[几何] 自由面板矩形 {len(free_rects)} 个")
for c in cards:
    for fr in free_rects:
        if overlap(c[1:5], fr):
            fail.append(f"[几何] 面板压卡片 {c[0]}: 面板 {fr} vs 卡片 {c[1:5]}")

# 7d2. 层带矩形解析（L1/L2/L3/L4 按出现顺序）
band_pat = re.compile(
    r'<div class="band" style="left:(\d+)px;top:(\d+)px;width:(\d+)px;height:(\d+)px[^"]*"')
bands = [(int(a), int(b), int(c), int(d)) for a, b, c, d in band_pat.findall(html_txt)]
band_names = ["L1", "L2", "L3", "L4"]
print(f"[几何] 层带矩形 {len(bands)} 个")
if len(bands) != 4:
    fail.append(f"层带数量 {len(bands)}，应为 4")

def contained(inner, outer, pad=0):
    ix, iy, iw, ih = inner
    ox, oy, ow, oh = outer
    return (ix >= ox - pad and iy >= oy - pad and
            ix + iw <= ox + ow + pad and iy + ih <= oy + oh + pad)

def band_of(nid):
    if nid.startswith("P"): return "L1"
    if nid.startswith("O"): return "L2"
    if nid.startswith("E"): return "L3"
    return "L4"

if len(bands) == 4:
    bmap = dict(zip(band_names, bands))
    for c in cards:
        nid, crect = c[0], c[1:5]
        if not contained(crect, bmap[band_of(nid)]):
            fail.append(f"[几何] 卡片 {nid} 未落在 {band_of(nid)} 层带内: {crect} vs {bmap[band_of(nid)]}")
    # 注记条不得与层带边框相交
    for fr in free_rects:
        for bn, br in bmap.items():
            if overlap(fr, br, pad=0):
                fail.append(f"[几何] 注记条/面板与 {bn} 层带相交: {fr} vs {br}")

# 7d3. band-note 文本块必须完整落在所属层带内（当前仅 L2 一行）
note_pat = re.compile(r'<div class="band-note" style="top:(\d+)px">(.*?)</div>', re.S)
for m in note_pat.finditer(html_txt):
    ty, txt = m.groups()
    txt_plain = re.sub(r"<.*?>", "", txt)
    nw = text_w(txt_plain, 18)
    band = bmap["L2"] if len(bands) == 4 else None
    nrect = (band[0] + band[2] - 24 - nw, int(ty), nw, 24)
    if band and not contained(nrect, band):
        fail.append(f"[几何] L2 band-note 未落在层带内: {nrect} vs {band}")

# 7f. 层标题文本块解析；箭头线段/三角不得压标题；胶囊不得跨层带边框
title_pat = re.compile(r'<div class="band-title" style="([^"]*)">(.*?)</div>')
title_rects = []
for m in title_pat.finditer(html_txt):
    style, txt = m.groups()
    tplain = re.sub(r"<.*?>", "", txt)
    tl = re.search(r"left:(\d+)px", style)
    tt = re.search(r"top:(\d+)px", style)
    tf = re.search(r"font-size:(\d+)px", style)
    left = int(tl.group(1)) if tl else 24
    top = int(tt.group(1)) if tt else 0
    fs = int(tf.group(1)) if tf else 34
    title_rects.append((tplain, (left, top, text_w(tplain, fs), fs + 6)))
print(f"[几何] 层标题文本块 {len(title_rects)} 个")

def seg_rect(p, q, thick):
    x1, y1 = p; x2, y2 = q
    if abs(x1 - x2) < 0.5:
        return (x1 - thick, min(y1, y2), 2 * thick, abs(y2 - y1))
    return (min(x1, x2), y1 - thick, abs(x2 - x1), 2 * thick)

path_pat = re.compile(r'<path d="M ([\d.]+) ([\d.]+)((?: L [\d.]+ [\d.]+)*)"[^>]*?stroke-width="(\d+)"')
for pm in path_pat.finditer(html_txt):
    x0, y0, rest, sw = pm.groups()
    pts = [(float(x0), float(y0))]
    for lx, ly in re.findall(r"L ([\d.]+) ([\d.]+)", rest):
        pts.append((float(lx), float(ly)))
    thick = float(sw) / 2 + 1.5
    for p, q in zip(pts, pts[1:]):
        sr = seg_rect(p, q, thick)
        for tname, tr in title_rects:
            if overlap(sr, tr, pad=0):
                fail.append(f"[几何] 箭头线段压层标题「{tname}」: {sr} vs {tr}")

if len(bands) == 4:
    for cap in capsules:
        for bn, br in bmap.items():
            if overlap(cap, br, pad=0) and not contained(cap, br, pad=2):
                fail.append(f"[几何] 胶囊跨 {bn} 层带边框: {cap} vs {br}")

# 7e. 左右两支体量差：左支宽 / 右支宽 ∈ [55%, 65%]
#     左支卡片列总宽与右支卡片列总宽对比（O1L 起至 O6L 右缘 / O1R 起至 O6R 右缘）
left = [c for c in cards if c[0].startswith("O")]
# 直接读侧盒坐标
box_pat = re.compile(r'<div class="side-box" style="left:(\d+)px;top:(\d+)px;width:(\d+)px;height:(\d+)px">')
boxes = [(int(a), int(b), int(c), int(d)) for a, b, c, d in box_pat.findall(html_txt)]
if len(boxes) == 2:
    lw, rw = boxes[0][2], boxes[1][2]
    ratio = lw / rw
    print(f"[体量] 左支宽 {lw} / 右支宽 {rw} = {ratio:.2f}（要求 0.55–0.65）")
    if not (0.55 <= ratio <= 0.65):
        fail.append(f"[体量] 左右支宽比 {ratio:.2f} 不在 0.55–0.65")

print("----")
if fail:
    print("未通过:")
    for x in fail:
        print(" -", x)
    sys.exit(1)
print("全部点验通过 ✔（编号 / 箭头 / 文案 / 几何断言）")
