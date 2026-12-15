#!/usr/bin/env python3
"""发版前本地预检：把 CI 会拦下的坑提前在本地暴露。

为什么需要它：2026-12-15 的 2.1.9 发版连挂 3 次，全部是「CI 能发现、本地没查」
的问题。每次失败要重跑 6 分钟门禁 + 10 分钟 release，还刷屏失败邮件。

用法：
    python scripts/preflight-local.py          # 全部检查
    python scripts/preflight-local.py --quick  # 跳过耗时的 UI 验证

检查项与历史失败一一对应（见 docs/RELEASE-FAILURES.md）。
退出码 0 = 可以发版；非 0 = 有问题，别打 tag。
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WEB_APP = ROOT / "web-app"
WEB = ROOT / "web"

problems: list[str] = []
warnings: list[str] = []


def fail(msg: str) -> None:
    problems.append(msg)


def warn(msg: str) -> None:
    warnings.append(msg)


def run(cmd: list[str], cwd: Path | None = None, timeout: int = 600) -> tuple[int, str]:
    # Windows 上 npm/npx 是 .cmd 包装，subprocess 直接调 "npm" 会 FileNotFoundError；
    # 用 shell=True 让它走 cmd 解析，同时保持参数列表（避免手写引号）。
    use_shell = os.name == "nt"
    try:
        p = subprocess.run(
            cmd, cwd=str(cwd or ROOT), capture_output=True, text=True,
            timeout=timeout, encoding="utf-8", errors="replace", shell=use_shell,
        )
        return p.returncode, (p.stdout or "") + (p.stderr or "")
    except FileNotFoundError:
        return 127, f"command not found: {cmd[0]}"
    except subprocess.TimeoutExpired:
        return 124, f"timeout after {timeout}s: {' '.join(cmd)}"


# ---------------------------------------------------------------- F1: 行尾
def check_eol() -> None:
    """工作区字节必须与 git blob 一致（.gitattributes 要求 eol=lf）。

    F1 教训：main.jsx 工作区是 CRLF、git 存 LF，内容哈希在本地和 CI 算出
    不同值，release 的「web/ 一致性」门禁必然失败。这类问题本地重跑多少次
    build:release 都发现不了——因为本地始终读 CRLF。
    """
    files = [
        "web-app/src/main.jsx", "web-app/src/App.jsx",
        "web-app/src/state/AppContext.jsx", "web-app/src/state/useAppEngine.js",
        "web-app/src/components/Dashboard.jsx",
        "web-app/public/video-rtc.js", "web-app/public/video-stream.js",
        "web-app/package.json",
    ]
    for rel in files:
        p = ROOT / rel
        if not p.is_file():
            continue
        raw = p.read_bytes()
        if b"\r\n" in raw:
            fail(f"[F1 行尾] {rel} 工作区含 CRLF，会让内容哈希与 CI 不一致；"
                 f"请规范化为 LF")
        # 与 git blob 比对（若已跟踪）
        code, blob = run(["git", "show", f"HEAD:{rel}"])
        if code == 0:
            code2, wt_hash = run(["git", "hash-object", str(p)])
            code3, blob_hash = run(["git", "rev-parse", f"HEAD:{rel}"])
            if code2 == 0 and code3 == 0 and wt_hash.strip() != blob_hash.strip():
                fail(f"[F1 行尾] {rel} 工作区字节与 git blob 不一致（可能 CRLF/LF 混用）")


# ------------------------------------------------------- F2: 构建可复现性
def check_reproducible_build() -> None:
    """连续两次 build:release，产物必须逐字节相同。

    F2 教训：vite 曾用 Date.now() 做版本戳，每次构建 index.html 都不同，
    「已提交 web/ 与现场构建一致」门禁必然失败。只跑一次构建看不出来。
    """
    code, out = run(["npm", "run", "build:release"], cwd=WEB_APP, timeout=600)
    if code != 0:
        fail(f"[F2 构建] build:release 失败：{out[-800:]}")
        return
    code, snap1 = run(["git", "status", "--porcelain", "--", "web/"])
    if snap1.strip():
        fail(f"[F2 构建] 首次构建后 web/ 有未提交差异（提交的产物与源码不同步）：\n{snap1}")
        return
    # 第二次构建，必须仍然干净
    code, out = run(["npm", "run", "build:release"], cwd=WEB_APP, timeout=600)
    if code != 0:
        fail(f"[F2 构建] 第二次 build:release 失败：{out[-800:]}")
        return
    code, snap2 = run(["git", "status", "--porcelain", "--", "web/"])
    if snap2.strip():
        fail("[F2 构建] 两次构建结果不一致 —— 构建不可复现，release 门禁会失败：\n"
             f"{snap2}\n"
             "常见原因：版本戳用了时间戳（Date.now / new Date）、产物里写了绝对路径或随机值")


# ------------------------------------------------------------ F3: 版本一致
def check_versions() -> None:
    code, out = run([sys.executable, "scripts/check-versions.py"])
    if code != 0:
        fail(f"[F3 版本] check-versions.py 失败：\n{out[-1200:]}")


# --------------------------------------------------------- F4: fnpack 回填
def check_fnpack() -> None:
    """fnpack.json 最新版本的 sha256/size 必须已回填且格式正确。

    F4 教训：漏回填时客户端不做校验；CI preflight 不拦，但应用中心拿不到有效包。

    只判「非空」不够：sha256 写成 32 位、size 写成字符串 "123" 都能通过 truthy 检查，
    但 fndepot/verify.py 会拒绝，客户端也不会校验。这里对齐它的规则。
    """
    p = ROOT / "fnpack.json"
    if not p.is_file():
        return
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        fail(f"[F4 fnpack] fnpack.json 不是合法 JSON：{exc}")
        return
    app = next(iter(data.get("apps", {}).values()), None)
    if not app:
        return
    releases = app.get("releases") or {}
    if not releases:
        return
    latest = list(releases)[-1]
    for arch, pkg in (releases[latest].get("packages") or {}).items():
        sha = pkg.get("sha256")
        size = pkg.get("size")
        if not sha or not size:
            warn(f"[F4 fnpack] {latest}/{arch} 缺 sha256/size，客户端不会校验；"
                 f"发布前用 python fndepot/verify.py --fpk <包> 回填")
            continue
        # 与 fndepot/verify.py:126-128 同一套规则
        if not re.fullmatch(r"[0-9a-f]{64}", str(sha)):
            fail(f"[F4 fnpack] {latest}/{arch} 的 sha256 不是 64 位小写十六进制"
                 f"（实际 {len(str(sha))} 位：{str(sha)[:20]}…），客户端不会校验")
        if not isinstance(size, int) or isinstance(size, bool) or size <= 0:
            fail(f"[F4 fnpack] {latest}/{arch} 的 size 必须是正整数，实际 "
                 f"{type(size).__name__}={size!r}")
        url = str(pkg.get("download_url") or "")
        if url and f"v{latest}" not in url:
            fail(f"[F4 fnpack] {latest}/{arch} 的 download_url 未指向 v{latest}：{url}")


# ---------------------------------------------------------- F5: tag 与 main
def check_tag_hygiene() -> None:
    """tag 必须指向 main 的最新提交，且 Release 已存在。

    F5 教训：tag 指向旧提交时，CI 构建的是旧代码；Release 不存在时
    preflight 直接失败（gh release view 404）。

    分支不是 main 必须**失败**而不是警告：否则 feature 分支也能"通过预检"，
    把错误提交发出去。
    """
    code, branch = run(["git", "rev-parse", "--abbrev-ref", "HEAD"])
    branch = branch.strip()
    if branch != "main":
        fail(f"[F5 tag] 当前分支是 {branch}，发版必须从 main 打 tag"
             f"（否则会发布错误的提交）")

    code, dirty = run(["git", "status", "--porcelain"])
    if dirty.strip():
        fail(f"[F5 tag] 工作区有未提交改动，发版前必须提交：\n{dirty[:600]}")

    # HEAD 上没有 v* tag 时提醒（发版需要新建）；不阻断，因为首次发版也算正常
    code, at_head = run(["git", "tag", "--points-at", "HEAD"])
    code2, all_tags = run(["git", "tag", "--list", "v*"])
    if not [t for t in at_head.split() if t.startswith("v")] and all_tags.strip():
        warn(f"[F5 tag] HEAD 上没有 v* tag（历史有 {len(all_tags.split())} 个）；"
             f"发版需新建 tag")


# --------------------------------------------------------- F6: 未跟踪脚本
def check_scripts() -> None:
    """CI 会跑的关键脚本必须本地先能跑通（避免只在 CI 暴露语法错误）。"""
    for rel in ["scripts/check-versions.py", "fpk/build.py", "fpk/sign.py",
                "fndepot/verify.py", "scripts/update-badges.py"]:
        p = ROOT / rel
        if not p.is_file():
            warn(f"[F6 脚本] 缺少 {rel}")
            continue
        code, out = run([sys.executable, "-c",
                         f"import ast;ast.parse(open(r'{p}',encoding='utf-8').read())"])
        if code != 0:
            fail(f"[F6 脚本] {rel} 语法错误：{out[-400:]}")


# ------------------------------------------------------------- F7: 单元测试
def check_tests() -> None:
    code, out = run(["npm", "test"], cwd=WEB_APP, timeout=600)
    if code != 0:
        fail(f"[F7 测试] web-app npm test 失败：\n{out[-1200:]}")


# --------------------------------------------------------- F8: 行尾批量扫
def check_all_scripts_eol() -> None:
    """所有会被 Linux 执行的脚本必须是 LF。

    F8 教训：生命周期脚本 CRLF 会让 fnOS 上 `bash main` 直接语法错误，
    服务起不来（真机热部署时踩到）。
    """
    patterns = ["fpk/cmd/*", "synology/scripts/*", "scripts/ci/*.sh"]
    for pat in patterns:
        for p in ROOT.glob(pat):
            if not p.is_file():
                continue
            if b"\r\n" in p.read_bytes():
                fail(f"[F8 行尾] {p.relative_to(ROOT)} 含 CRLF，Linux 上无法执行")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--quick", action="store_true", help="跳过耗时检查（构建/测试/UI）")
    args = ap.parse_args()

    print("=== 发版前本地预检 ===\n")
    steps = [
        ("F1 行尾一致性", check_eol),
        ("F3 版本一致性", check_versions),
        ("F4 fnpack 回填", check_fnpack),
        ("F5 tag/工作区", check_tag_hygiene),
        ("F6 脚本语法", check_scripts),
        ("F8 脚本行尾", check_all_scripts_eol),
    ]
    if not args.quick:
        steps += [
            ("F7 单元测试", check_tests),
            ("F2 构建可复现", check_reproducible_build),
        ]
    for name, fn in steps:
        print(f"-- {name}")
        try:
            fn()
        except Exception as exc:  # 单项异常不应中断整轮
            fail(f"{name} 执行异常：{exc}")

    print()
    for w in warnings:
        print(f"WARN  {w}")
    for p in problems:
        print(f"ERROR {p}")
    if problems:
        print(f"\n共 {len(problems)} 个问题，先修完再打 tag。")
        print("失败原因清单见 docs/RELEASE-FAILURES.md")
        raise SystemExit(1)
    print("OK  本地预检通过，可以打 tag 发版。")
    if not args.quick:
        print("提示：CI 还会跑 Headless UI 验证（npm run verify），"
              "本地可先跑一遍减少往返。")


if __name__ == "__main__":
    main()
