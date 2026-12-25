# 发版失败原因清单

> 每次发版失败后在这里追加一条。目的不是追责，是让**下一个发版的人（或代理）**
> 不必再踩同一个坑。
>
> 配套工具：`python scripts/preflight-local.py` —— 把下面能自动化的检查前置到本地。

## 为什么这份清单值得维护

2026-12-15 发 2.1.9 时，一次发版连挂 3 次，每次都要重跑 6 分钟门禁 + 10 分钟 release，
还刷屏失败邮件。**这 3 次失败全部可以在本地提前发现**——问题不在 CI 太严，
在于本地没有对应的检查动作。

历史统计（release.yml 前 13 次运行）：9 成功 / 3 失败 / 1 取消。3 次失败中有 2 次
发生在同一天，且都是同一类根因（构建可复现性）。

---

## 已发生的失败

### F1 · 工作区 CRLF 导致构建哈希与 CI 不一致（2026-12-15，2 次）

**现象**
```
已提交的 web/ 与 npm run build:release 产物不一致，请本地执行 build:release 后提交 web/
 M web/index.html
```
只有 `web/index.html` 的 `?v=` 版本戳不同（如 `6364d4c65a1d` vs `cc2108520f72`）。

**根因**
`web-app/src/main.jsx` 的**工作区字节是 CRLF，git 存储是 LF**（`.gitattributes`
规定 `eol=lf`）。版本戳改成「源码内容哈希」后直接读工作区字节：
- 本地（CRLF）→ 一个哈希
- CI（checkout 后是 LF）→ 另一个哈希

**为什么本地难发现**
本地反复 `build:release` 都一致（始终读 CRLF），只有 Linux checkout 后才暴露。

**修法**
把该文件规范化为 LF：
```bash
python -c "import io;p='web-app/src/main.jsx';s=io.open(p,'rb').read();io.open(p,'wb').write(s.replace(b'\r\n',b'\n'))"
```
然后重新 `npm run build:release` 并提交 `web/`。

**预防**
- `scripts/preflight-local.py` 的 F1 检查：比对工作区字节与 git blob
- 任何「读文件字节算哈希」的逻辑，都必须先确保工作区行尾与 `.gitattributes` 一致

---

### F2 · 版本戳用 `Date.now()` 导致构建不可复现（2026-12-15，1 次）

**现象**
同上，`web/index.html` 每次构建都变。

**根因**
`web-app/vite.config.js` 用 `String(Date.now())` 做 `?v=` 戳。每次构建都不同，
「已提交 web/ 与现场构建一致」门禁**必然**失败。

**为什么本地难发现**
只跑一次构建看不出问题——必须**连续构建两次**并比对。

**修法**
改成源码内容哈希（sha256 前 12 位），保留 `IMI_BUILD_STAMP` 环境变量覆盖。

**预防**
- `scripts/preflight-local.py` 的 F2 检查：连续两次构建，要求 `git status -- web/` 为空

---

### F3 · `sha256sums` job 没有 checkout，`gh` 推断不出仓库（2026-12-05）

**现象**
```
failed to run git: fatal: not a git repository (or any of the parent directories): .git
##[error]Process completed with exit code 1.
```

**根因**
该 job 没有 `actions/checkout`，`gh release download/delete-asset` 依赖 git 上下文
推断仓库，推断失败。

**修法**
所有 `gh` 命令显式加 `--repo "${GITHUB_REPOSITORY}"`。已修复。

**预防**
新增的无 checkout job，凡是用 `gh` 都必须带 `--repo`。

---

### F4 · 版本号 bump 后未重建 web/，缓存戳与 CI 不一致（2026-12-22，2.2.1）

**现象**
release.yml 的 `Web verify (gate)` 失败：`已提交的 web/ 与 npm run build:release 产物不一致，请本地执行 build:release 后提交 web/`。差异只有 `web/index.html` 的 `?v=` 缓存戳（`19107433e555` vs `76cc0dd5a21a`）。

**根因**
`web/index.html` 的 `?v=` 是源码内容哈希，参与计算的源码包含 `web-app/package.json`。PR #18 只把版本号从 2.2.0 升到 2.2.1，没有重新 `npm run build:release` 并提交 `web/index.html`；日常 PR 的 `Web build + UI verify` 不跑「已提交 web/ == 现场构建」门禁，release.yml 才跑。

**为什么本地没发现**
版本准备只跑了 `preflight-local.py --quick`（跳过构建一致性检查），又只试构建了 fpk，没有重建 web。

**修法**
```bash
cd web-app && npm run build:release && cd ..
git add web/ && git commit ...
# 合入 main 后把 tag 移到最新 main 重新触发 release.yml
git tag -f v2.2.1 -m "IMI-LAN 2.2.1" && git push --force origin v2.2.1
```

**预防**
- 版本号改动清单必须包含「重建 web/ 并提交」；bump 后跑全量 `python scripts/preflight-local.py`（不要 `--quick`）。

### F5 · 版本 bump 脚本写出 CRLF 后立刻构建，提交前又转回 LF 导致缓存戳不一致（2026-12-25，2.2.4）

**现象**
release.yml 的 `Web verify (gate)` 失败：已提交的 `web/` 与现场 `build:release` 不一致，差异仅 `web/index.html` 的 `?v=`（`48ca66863715` vs 现场重建值）。随后按 LF 工作区重建得到 `a8d11fed54b0`，PR 的 Web verify 通过。

**根因**
`?v=` 由源码内容哈希（含 `web-app/package.json` 字节）计算。在 Windows 上用 Python `json.dumps` 回写 `package.json` 时默认换行是 CRLF，紧接执行的 `build:release` 读到 CRLF 的 `package.json`，算出的戳与 Linux CI（LF checkout）不同；之后提交前才把行尾规范化为 LF。虽然与 F4 同属「web 与现场构建不一致」，但这次是**重建时机在行尾规范化之前**，不是漏重建。

**为什么本地没发现**
本地构建与本地比对都基于同一份 CRLF 的 `package.json`，自洽；日常 PR CI 不比对「已提交 web/ == 现场构建」，只有 release.yml 的 verify 门禁检查。

**修法**
```bash
# 先把所有改动文本文件（尤其 package*.json）规范化为 LF，再构建
python - <<'PY'
import subprocess, pathlib
for f in subprocess.check_output(["git","diff","--name-only"], text=True).split():
    p = pathlib.Path(f)
    if p.is_file() and b"\r\n" in p.read_bytes():
        p.write_bytes(p.read_bytes().replace(b"\r\n", b"\n"))
PY
cd web-app && npm run build:release && cd ..
git add web/ && git commit -m "fix(web): 重建 <版本> 的 web/index.html 资源指纹"
```
合入 main 后把 tag 移到最新 main（`gh release delete vX.Y.Z --yes --cleanup-tag` 再 `gh release create ... --target main`）重新触发 release.yml。

**预防**
- 任何写 JSON/文本的版本 bump 脚本都用 `newline="\n"` 或在 bump 之后、build 之前统一做 LF 规范化。
- 预检 `preflight-local.py` 目前只对固定 8 个文件做 F1 行尾检查，`web-app/package.json` 在列而 `desktop/package.json` 不在；执行全量预检（F2 两次构建 + git status 比对）可在本地暴露，但当前脚本未覆盖所有参与哈希的文件。
- 经验：先在提交后的干净工作树（CI 等价）下 `npm run build:release` 再核对 `git status -- web/`，不要边改版本脚本边构建。

---

## 高发风险点（尚未造成失败，但容易踩）

| 风险 | 触发条件 | 预防 |
|---|---|---|
| Release 不存在 | 直接推 tag，preflight 的 `gh release view` 404 | 先 `gh release create`，再推 tag |
| tag 指向旧提交 | 修完代码忘了移 tag | `git tag -f` + `git push --force origin <tag>` |
| main 受保护推不上 | 直接 `git push origin main` | 走 PR；4 项必需检查通过后合并 |
| fnpack 未回填 | 忘记 `verify.py --fpk` | 预检 F4 会 WARN；发布前必须回填 |
| 生命周期脚本 CRLF | 在 Windows 编辑 `fpk/cmd/*`、`synology/scripts/*` | 预检 F8 检查；`bash -n` 无法发现 |
| 补丁清单不一致 | 只改 `build-engine.sh` 或只改 `fpk/build.py` | CI preflight 有门禁，预检也应比对 |

---

## 标准发版流程（按顺序，别跳）

> 关键约束：`main` 受保护（只能走 PR），而预检 F5 要求「在 main 上且工作区干净」。
> 所以顺序必须是：**先在发布分支上准备并提交 → PR 合入 main → 切到 main → 预检 → 打 tag**。
> 反过来做（先在 main 上预检再提交）会自相矛盾：干净树没东西可提交，有改动又过不了 F5。

```bash
# ── 阶段一：在发布分支上准备 ─────────────────────────────
# 1. 从最新 main 开发布分支
git checkout main && git pull
git checkout -b release/X.Y.Z

# 2. 提升版本号（package.json / package-lock / fpk/manifest / fnpack.json）
#    本地出包并回填 sha256/size
python fpk/build.py && python fpk/sign.py --key ... --cert ...
python fndepot/verify.py --fpk fpk/dist/imi-lan_X.Y.Z_x86.fpk

# 3. 重建前端产物并刷新徽章，然后提交
cd web-app && npm run build:release && cd ..
python scripts/update-badges.py
git add -A && git commit -m "chore(release): X.Y.Z"

# 4. 在分支上跑预检（F5 此时会提示「不在 main」，属预期；其余项必须全绿）
python scripts/preflight-local.py

# ── 阶段二：合入 main ───────────────────────────────────
# 5. 走 PR（main 受保护）
gh pr create --base main --head release/X.Y.Z --title "release: X.Y.Z" --body ...
gh pr checks <n>        # 等全部 pass
gh pr merge <n> --merge

# ── 阶段三：在 main 上发版 ──────────────────────────────
# 6. 切到 main 并确认干净
git checkout main && git pull && git status --short   # 必须为空

# 7. 最终预检（这次必须全绿，包括 F5 分支检查）
python scripts/preflight-local.py --quick

# 8. Headless UI 验证（CI 也会跑，本地先跑省一轮往返，约 6 分钟）
cd web-app && npm run verify && cd ..

# 9. 创建 Release（preflight 要求它先存在）
gh release create vX.Y.Z --target main --title "IMI-LAN X.Y.Z" --notes "发布中"

# 10. 打 tag 并推送（触发构建）
git tag vX.Y.Z -m "IMI-LAN X.Y.Z" && git push origin vX.Y.Z

# 11. 等 CI（约 9 分钟），确认 6 项产物齐全
gh release view vX.Y.Z --json assets

# 12. 生成 release notes（含国内镜像）并覆盖
python scripts/gen-release-notes.py --version X.Y.Z --body /tmp/body.md --out /tmp/notes.md
gh release edit vX.Y.Z --notes-file /tmp/notes.md

# 13. 刷新徽章（下载数会变，走 PR）
python scripts/update-badges.py
git checkout -b chore/badges-X.Y.Z && git add -A \
  && git commit -m "chore(release): 徽章更新到 vX.Y.Z" && git push -u origin chore/badges-X.Y.Z
gh pr create --base main --head chore/badges-X.Y.Z ...
```

### 如果 CI 已经失败、需要重新触发

```bash
# 修完问题、PR 已合入 main 后：把 tag 移到最新 main 再强推
git checkout main && git pull
git tag -f vX.Y.Z -m "IMI-LAN X.Y.Z"
git push origin vX.Y.Z --force     # 会重新触发 release.yml
```

---

## 记一条新失败时，请包含

1. **现象**：CI 报错原文（不要只写"失败了"）
2. **根因**：为什么发生，不是"哪个文件改了"
3. **为什么本地没发现**：这一栏最重要，决定预防措施
4. **修法**：可直接复制的命令或 diff
5. **预防**：能否加进 `preflight-local.py`？加不了就写清人工检查点
