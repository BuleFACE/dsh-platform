# -*- coding: utf-8 -*-
"""无头截图驱动：调用 Chrome headless 把 HTML 栅格化为 2560x1600 PNG。
Chrome 对非 ASCII 输出路径不稳，先截到 TEMP 的 ASCII 临时文件，再回拷为中文名。
"""
import os
import shutil
import subprocess
import sys

DIR = os.path.dirname(os.path.abspath(__file__))
CHROME = r"C:\Program Files\Google\Chrome\Application\chrome.exe"

def main():
    # 1. 重新生成 HTML，保证源文件与图一致
    subprocess.run([sys.executable, os.path.join(DIR, "build_arch.py")], check=True)

    html = os.path.join(DIR, "主架构图-2560x1600.html")
    png = os.path.join(DIR, "主架构图-2560x1600.png")

    tmp_html = os.path.join(os.environ["TEMP"], "arch_dsh.html")
    tmp_png = os.path.join(os.environ["TEMP"], "arch_dsh.png")
    shutil.copy(html, tmp_html)
    if os.path.exists(tmp_png):
        os.remove(tmp_png)

    url = "file:///" + tmp_html.replace("\\", "/")
    subprocess.run([
        CHROME,
        "--headless=new",
        "--disable-gpu",
        "--force-device-scale-factor=1",
        "--hide-scrollbars",
        "--window-size=2560,1600",
        f"--screenshot={tmp_png}",
        url,
    ], check=True)

    if not os.path.exists(tmp_png):
        raise SystemExit(f"截图失败：{tmp_png} 未生成")
    shutil.move(tmp_png, png)
    print("PNG:", png)

if __name__ == "__main__":
    main()
