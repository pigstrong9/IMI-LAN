#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Release notes 生成器 —— 正文手写，下载区自动生成（含国内中转链接）。

发版时手写的是「正文」（新增/修复/已知限制），下载区的表格最容易写错、
最容易忘记加中转链接，也最容易和实际资产对不上。这个脚本只负责这一块：

    python scripts/gen-release-notes.py \\
        --version 2.1.7 \\
        --body .tmp/release-notes-body-2.1.7.md \\
        --out  .tmp/release-notes-2.1.7.md

    gh release edit v2.1.7 --notes-file .tmp/release-notes-2.1.7.md

资产清单默认从 GitHub API 读（发布后才有），也可以用 --asset 手工喂：

    --asset imi-lan_2.1.7_x86.fpk:11725923 --asset ...

设计要点
--------
* 正文文件里**不要**再写「下载」章节，脚本会追加；已经存在则报错退出，
  避免同一份东西两处维护、两处打架。
* 中转链接默认做**在线可用性探测**，只输出真正能下到正确字节的镜像。
  镜像会挂、会换域名，写死的名单靠不住；探测失败的会在 stderr 提示并剔除。
  用 --no-check 跳过探测（离线/断网时），此时全部镜像都写上。
* 探测不是「能连上就算」：断言 HTTP 200 且 Content-Length 与资产的真实
  大小一致（Range 请求时断言返回的 Content-Range），否则一个返回 200
  的劫持页也会被当成可用。
* 中转名单与前端 web-app/src/lib/update.js 的 API_SOURCES 保持一致，
  改一处请同时改另一处（前端那份用于运行时检查更新，这份用于文档链接）。

退出码：0 成功；1 输入/网络错误；2 某镜像探测失败（仍会产出 notes）。
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import urllib.error
import urllib.request

REPO = 'pigstrong9/IMI-LAN'
GH = 'https://github.com'
API = f'https://api.github.com/repos/{REPO}'

# 与 web-app/src/lib/update.js 的 API_SOURCES 对齐（前端运行时检查更新用那份）。
# pages=True 表示该镜像也能代理 HTML 页面（发布页 / Release 列表）；
# ghfast 实测只能代理资产下载，/tag/ 页面返回空回复，故 pages=False。
MIRRORS = [
    {'key': 'ghproxy', 'label': 'gh-proxy', 'prefix': 'https://gh-proxy.com/', 'pages': True},
    {'key': 'ghfast', 'label': 'ghfast', 'prefix': 'https://ghfast.top/', 'pages': False},
    {'key': 'monlor', 'label': 'monlor', 'prefix': 'https://gh.monlor.com/', 'pages': True},
]

# 资产 → 平台。顺序即表格顺序。匹配用正则作用于资产名。
PLATFORMS = [
    ('fnos-x86', 'fnOS（飞牛 · x86）', r'_x86\.fpk$'),
    ('fnos-arm', 'fnOS（飞牛 · ARM64）', r'_arm\.fpk$'),
    ('synology-x86_64', '群晖 DSM 7（x86_64）', r'_x86_64\.spk$'),
    ('synology-armv8', '群晖 DSM 7（ARMv8）', r'_armv8\.spk$'),
    ('win', 'Windows（x64 安装包）', r'-win-x64\.exe$'),
    ('mac', 'macOS（Apple Silicon）', r'-mac-arm64\.dmg$'),
    ('android', 'Android（arm64-v8a）', r'arm64_release\.apk$'),
]
SUMS = ('sums', '校验文件（SHA256）', r'^SHA256SUMS\.txt$')

TIMEOUT = 30


# --------------------------------------------------------------------------
# 资产清单
# --------------------------------------------------------------------------

def fetch_assets(version: str) -> list[tuple[str, int]]:
    """从 GitHub API 取该 tag 的资产列表 [(name, size), ...]。"""
    url = f'{API}/releases/tags/v{version}'
    req = urllib.request.Request(url, headers={'Accept': 'application/vnd.github+json',
                                               'User-Agent': 'imi-lan-gen-release-notes'})
    token = os.environ.get('GH_TOKEN') or os.environ.get('GITHUB_TOKEN')
    if token:
        req.add_header('Authorization', f'Bearer {token}')
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
            data = json.load(resp)
    except urllib.error.HTTPError as exc:
        sys.exit(f'[FAIL] GitHub API {exc.code} for {url} -- create the Release first '
                 f'(release.yml Preflight requires it to exist)')
    except Exception as exc:  # noqa: BLE001
        sys.exit(f'[FAIL] cannot read asset list: {exc} (or pass --asset manually)')
    assets = [(a['name'], int(a.get('size') or 0)) for a in data.get('assets') or []]
    if not assets:
        sys.exit(f'[FAIL] v{version} has no assets -- CI not finished, or wrong tag?')
    return assets


def parse_asset_args(values: list[str]) -> list[tuple[str, int]]:
    out = []
    for raw in values:
        name, _, size = raw.rpartition(':')
        if not name:
            name, size = raw, '0'
        if not size.lstrip('-').isdigit():
            sys.exit(f'[FAIL] --asset expects name:size, got {raw!r}')
        out.append((name, int(size)))
    return out


# --------------------------------------------------------------------------
# 镜像探测
# --------------------------------------------------------------------------

def probe(url: str, expect_size: int) -> tuple[bool, str]:
    """探测 url 是否真能下到 expect_size 字节。返回 (ok, 说明)。

    只发 Range: bytes=0-0，避免为了校验镜像去下 120MB 的安装包。
    断言 200/206 且长度对得上；返回 200 但长度是别的（劫持页/软 404）判失败。
    """
    req = urllib.request.Request(url, headers={
        'Range': 'bytes=0-0',
        'User-Agent': 'Mozilla/5.0 (compatible; imi-lan-mirror-check)',
    })
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
            code = resp.status
            if code not in (200, 206):
                return False, f'HTTP {code}'
            total = int(resp.headers.get('Content-Length') or 0)
            ranged = resp.headers.get('Content-Range') or ''
            if code == 206 and ranged:
                m = re.search(r'/(\d+)\s*$', ranged)
                if m:
                    total = int(m.group(1))
            body = resp.read(1)
    except urllib.error.HTTPError as exc:
        return False, f'HTTP {exc.code}'
    except Exception as exc:  # noqa: BLE001
        return False, type(exc).__name__
    if not body:
        # assets 都不为空，一个字节都读不到说明镜像没真正转发
        return False, 'empty body'
    if expect_size and total and total != expect_size:
        return False, f'size {total} != {expect_size}'
    return True, 'ok'


# --------------------------------------------------------------------------
# 渲染
# --------------------------------------------------------------------------

def human(n: int) -> str:
    if n <= 0:
        return '—'
    if n >= 1024 * 1024:
        return f'{n / 1024 / 1024:.1f} MB'
    if n >= 1024:
        return f'{n / 1024:.1f} KB'
    return f'{n} B'


def slug(name: str) -> str:
    return re.sub(r'[^a-z0-9]+', '-', name.lower()).strip('-')


def classify(assets: list[tuple[str, int]]) -> tuple[list[dict], dict | None, list[str]]:
    rows, sums, unknown = [], None, []
    for name, size in assets:
        if re.search(SUMS[2], name):
            sums = {'name': name, 'size': size, 'key': SUMS[0], 'label': SUMS[1]}
            continue
        for key, label, pattern in PLATFORMS:
            if re.search(pattern, name, re.I):
                rows.append({'key': key, 'label': label, 'name': name, 'size': size})
                break
        else:
            # 新增了没归类的产物：仍然列出来（不能丢链接），但要让发版的人知道
            unknown.append(name)
            rows.append({'key': slug(name), 'label': '其他', 'name': name, 'size': size})
    order = {k: i for i, (k, _, _) in enumerate(PLATFORMS)}
    rows.sort(key=lambda r: order.get(r['key'], len(PLATFORMS)))
    return rows, sums, unknown


def build_download_section(version: str, assets: list[tuple[str, int]],
                           mirrors: list[dict]) -> str:
    rows, sums, _unknown = classify(assets)
    tag = f'v{version}'
    lines: list[str] = []
    refs: list[str] = []

    def link_ref(asset_name: str, mkey: str, prefix: str) -> str:
        rid = f'{slug(asset_name)}-{mkey}'
        refs.append(f'[{rid}]: {prefix}{GH}/{REPO}/releases/download/{tag}/{asset_name}')
        return rid

    lines.append('### 下载\n')
    if mirrors:
        mirror_pages = [m for m in mirrors if m.get('pages')]
        if mirror_pages:
            seen = ' · '.join(f'[{m["label"]}]({m["prefix"]}{GH}/{REPO}/releases/tag/{tag})'
                              for m in mirror_pages)
            lines.append(f'> 打不开 GitHub 时用中转（内容一致）：发布页 {seen}\n')
    else:
        lines.append('> ⚠️ 当前所有中转镜像探测失败，只提供直连链接，请稍后重试或反馈。\n')

    lines.append('| 平台 | 文件 | 大小 | 下载 |')
    lines.append('|---|---|---|---|')

    for row in rows:
        rides = [link_ref(row['name'], 'direct', '')]
        labels = ['直连']
        for m in mirrors:
            rides.append(link_ref(row['name'], m['key'], m['prefix']))
            labels.append(m['label'])
        cells = ' · '.join(f'[{lab}][{rid}]' for lab, rid in zip(labels, rides))
        lines.append(f'| {row["label"]} | `{row["name"]}` | {human(row["size"])} | {cells} |')

    if sums:
        rides = [link_ref(sums['name'], 'direct', '')]
        labels = ['直连']
        for m in mirrors:
            rides.append(link_ref(sums['name'], m['key'], m['prefix']))
            labels.append(m['label'])
        cells = ' · '.join(f'[{lab}][{rid}]' for lab, rid in zip(labels, rides))
        lines.append(f'| 全部产物的校验值 | `{sums["name"]}` | {human(sums["size"])} | {cells} |')

    lines.append('')
    lines.append('校验：Windows 用 `certutil -hashfile <文件> SHA256`，'
                 'macOS / Linux 用 `shasum -a 256 <文件>`，与 `SHA256SUMS.txt` 逐项比对。')
    if mirrors:
        labels = ' / '.join(m['label'] for m in mirrors)
        lines.append(f'中转（{labels}）只镜像 GitHub 域名，下载到的字节与直连完全相同，'
                     '校验值一样能对上。')
    lines.append('')
    lines.extend(refs)
    lines.append('')
    return '\n'.join(lines)


# --------------------------------------------------------------------------

def main() -> int:
    # Windows 控制台默认 GBK，正文里有 ⚠️ / 「」 之类字符，直接 write 会
    # UnicodeEncodeError 崩掉。统一改成 UTF-8 + replace：宁可显示成问号，
    # 也不能因为终端编码把整个发版流程打断。
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding='utf-8', errors='replace')
        except (AttributeError, ValueError):  # 被重定向到不支持 reconfigure 的对象
            pass

    ap = argparse.ArgumentParser(description='生成带国内中转链接的 Release notes')
    ap.add_argument('--version', required=True, help='版本号，不带 v（如 2.1.7）')
    ap.add_argument('--body', required=True, help='手写的正文 markdown（不含下载章节）')
    ap.add_argument('--out', help='输出文件；缺省打印到 stdout')
    ap.add_argument('--asset', action='append', default=[],
                    help='手工指定资产 name:size，可重复；给定时不查 GitHub API')
    ap.add_argument('--no-check', action='store_true',
                    help='跳过镜像在线探测（离线时用，会把所有镜像都写上）')
    ap.add_argument('--require-mirror', type=int, default=1, metavar='N',
                    help='至少要有 N 个可用镜像，否则退出码 2（默认 1；0 表示不要求）')
    args = ap.parse_args()

    version = args.version.strip().lstrip('vV')
    if not re.fullmatch(r'\d+\.\d+\.\d+', version):
        sys.exit(f'[FAIL] version must be X.Y.Z, got {args.version!r}')

    if not os.path.isfile(args.body):
        sys.exit(f'[FAIL] body file not found: {args.body}')
    with open(args.body, encoding='utf-8') as fh:
        body = fh.read().rstrip() + '\n'
    if re.search(r'^#{1,6}\s*下载\s*$', body, re.M):
        sys.exit('[FAIL] body already contains a "下载" section -- remove it, '
                 'the download section is generated')

    assets = parse_asset_args(args.asset) if args.asset else fetch_assets(version)
    print(f'[INFO] v{version}: {len(assets)} assets')

    _rows, _sums, unknown = classify(assets)
    for name in unknown:
        print(f'[WARN] unclassified asset listed last (add it to PLATFORMS): {name}',
              file=sys.stderr)

    # 探测每个镜像（用第一个非校验文件当探针，体积最大最具代表性）
    mirrors: list[dict] = []
    probe_targets = [a for a in assets if not re.search(SUMS[2], a[0])] or assets
    probe_name, probe_size = max(probe_targets, key=lambda a: a[1])

    for m in MIRRORS:
        entry = dict(m)
        if args.no_check:
            print(f'[SKIP] {m["label"]}: not probed (--no-check)')
            mirrors.append(entry)
            continue
        url = f'{m["prefix"]}{GH}/{REPO}/releases/download/v{version}/{probe_name}'
        ok, why = probe(url, probe_size)
        print(f'[{" OK " if ok else "FAIL"}] {m["label"]}: {why}')
        if ok:
            mirrors.append(entry)

    section = build_download_section(version, assets, mirrors)
    text = body + '\n' + section

    if args.out:
        os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
        with open(args.out, 'w', encoding='utf-8', newline='\n') as fh:
            fh.write(text)
        print(f'[ OK ] wrote {args.out} ({len(text)} chars, {len(mirrors)} mirrors)')
    else:
        sys.stdout.write(text)

    if len(mirrors) < args.require_mirror:
        print(f'[WARN] only {len(mirrors)} mirror(s) usable, need {args.require_mirror}',
              file=sys.stderr)
        return 2
    return 0


if __name__ == '__main__':
    sys.exit(main())
