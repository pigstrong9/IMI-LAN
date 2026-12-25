#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""gen-release-notes.py 的自测。

跑法：

    python scripts/test_gen_release_notes.py

覆盖的是「会静默出错」的那几段逻辑，而不是拼字符串：

* 镜像探测**不是**「能连上就算可用」。软 404、劫持页、返回 200 但长度不对
  都必须判失败，否则发版时会把一条下不到正确文件的链接写进 Release notes，
  用户下完校验对不上才发现。
* 206 分段响应要靠 Content-Range 拿总长，否则每个连 Range 的镜像都会被误判。
* 资产归类必须覆盖各端（含群晖 x86_64 / ARMv8 两个 SPK），新增产物不能被悄悄丢链（丢链比链接错更糟）。
* 渲染出的每个 Markdown 引用都要有定义，否则表格里是一片坏链接。

用本地 HTTP 服务造确定性的响应，不依赖外网，也能离线跑。
"""

from __future__ import annotations

import http.server
import importlib.util
import re
import socketserver
import sys
import threading

SCRIPT = __file__.replace('test_gen_release_notes.py', 'gen-release-notes.py')
PAYLOAD = b'x' * 500
FAILURES: list[str] = []


def check(cond: bool, label: str, detail: str = '') -> None:
    if cond:
        print(f'[PASS] {label}')
    else:
        print(f'[FAIL] {label}{" — " + detail if detail else ""}')
        FAILURES.append(label)


def load_module():
    spec = importlib.util.spec_from_file_location('gen_release_notes', SCRIPT)
    if spec is None or spec.loader is None:
        sys.exit(f'[FAIL] 无法加载 {SCRIPT}')
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):  # 静音访问日志
        pass

    def do_GET(self):  # noqa: N802
        if self.path == '/wrong-length':
            self._send(200, len(PAYLOAD))
        elif self.path == '/ok':
            self._send(200, len(PAYLOAD))
        elif self.path == '/empty':
            self.send_response(200)
            self.send_header('Content-Length', '0')
            self.end_headers()
        elif self.path == '/range-ok':
            self.send_response(206)
            self.send_header('Content-Range', f'bytes 0-0/{len(PAYLOAD)}')
            self.send_header('Content-Length', '1')
            self.end_headers()
            self.wfile.write(b'x')
        else:
            self.send_response(404)
            self.end_headers()

    def _send(self, code: int, length: int) -> None:
        self.send_response(code)
        self.send_header('Content-Length', str(length))
        self.end_headers()
        self.wfile.write(PAYLOAD)


def main() -> int:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding='utf-8', errors='replace')
        except (AttributeError, ValueError):
            pass

    mod = load_module()

    # ---- 镜像探测 ---------------------------------------------------------
    with socketserver.TCPServer(('127.0.0.1', 0), Handler) as srv:
        port = srv.server_address[1]
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        base = f'http://127.0.0.1:{port}'

        probe_cases = [
            ('/wrong-length', 999, False, '200 但长度不对（软 404 / 劫持页）必须判失败'),
            ('/ok', len(PAYLOAD), True, '200 且长度正确 → 可用'),
            ('/ok', 0, True, '未知大小（0）不参与长度断言'),
            ('/empty', len(PAYLOAD), False, '200 但零字节 → 不可用'),
            ('/range-ok', len(PAYLOAD), True, '206 靠 Content-Range 拿总长 → 可用'),
            ('/missing', len(PAYLOAD), False, '404 → 不可用'),
        ]
        for path, expect, want, label in probe_cases:
            ok, why = mod.probe(base + path, expect)
            check(ok is want, label, f'probe={ok} ({why})')

        srv.shutdown()

    # ---- human() 边界 -----------------------------------------------------
    human_cases = [(0, '—'), (378, '378 B'), (1024, '1.0 KB'),
                   (11725923, '11.2 MB'), (126797756, '120.9 MB')]
    for n, expect in human_cases:
        got = mod.human(n)
        check(got == expect, f'human({n}) == {expect!r}', f'got {got!r}')

    # ---- 资产归类 ---------------------------------------------------------
    assets = [
        ('imi-lan_9.9.9_x86.fpk', 1),
        ('imi-lan_9.9.9_arm.fpk', 1),
        ('imi-lan_9.9.9-0001_x86_64.spk', 1),
        ('imi-lan_9.9.9-0001_armv8.spk', 1),
        ('IMI-LAN-Setup-9.9.9-win-x64.exe', 1),
        ('IMI-LAN-9.9.9-mac-arm64.dmg', 1),
        ('imi-lan_9.9.9_arm64_release.apk', 1),
        ('SHA256SUMS.txt', 378),
    ]
    rows, sums, unknown = mod.classify(assets)
    keys = [r['key'] for r in rows]
    check(keys == ['fnos-x86', 'fnos-arm', 'synology-x86_64', 'synology-armv8', 'win', 'mac', 'android'],
          '各端归类顺序正确', f'got {keys}')
    labels = [r['label'] for r in rows]
    check('fnOS（飞牛 · x86）' in labels and 'fnOS（飞牛 · ARM64）' in labels,
          'fnOS 双架构 fpk 分别标注 x86 / ARM64', f'got {labels}')
    check(sums is not None and sums['name'] == 'SHA256SUMS.txt', 'SHA256SUMS.txt 单独成行')
    check(not unknown, '各端齐全时无未归类产物', f'unknown={unknown}')

    # 未归类的产物不能被丢掉（丢链比链错更糟）
    rows2, _sums2, unknown2 = mod.classify([('mystery.tar.zst', 10)])
    check(len(rows2) == 1 and unknown2 == ['mystery.tar.zst'],
          '未归类产物仍然列出并回报', f'rows={rows2} unknown={unknown2}')

    # ---- Markdown 渲染 ----------------------------------------------------
    md = mod.build_download_section('9.9.9', assets, mod.MIRRORS)
    used = set(re.findall(r'\]\[([a-z0-9-]+)\]', md))
    defined = set(re.findall(r'^\[([a-z0-9-]+)\]:', md, re.M))
    check(used == defined, '渲染出的引用与定义一一对应',
          f'used-not-defined={used - defined}, defined-unused={defined - used}')
    for mirror in mod.MIRRORS:
        hits = md.count(f'[{mirror["label"]}]')
        check(hits >= 5, f'每个资产行都带 {mirror["label"]} 中转',
              f'只出现 {hits} 次')
    check('releases/download/v9.9.9/' in md, '下载链接固定在版本 tag 上（不随 latest 漂移）')
    check(md.count('SHA256SUMS.txt') >= 4, '校验文件也提供中转链接')

    # 没有可用镜像时要有明确告警，而不是静默生成一堆直连
    md_no_mirror = mod.build_download_section('9.9.9', assets, [])
    check('中转镜像探测失败' in md_no_mirror, '全部镜像不可用时有显式告警')

    print()
    if FAILURES:
        print(f'{len(FAILURES)} 项失败')
        return 1
    print('全部通过')
    return 0


if __name__ == '__main__':
    sys.exit(main())
