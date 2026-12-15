# Release notes 正文模板

只写**正文**，不要写「下载」章节 —— 下载区（含国内中转链接）由
`scripts/gen-release-notes.py` 根据 Release 上的真实资产自动生成。

（发版细则另见根目录 `AGENTS.md`，该文件是本机规范、按设计不入库，所以这里的
命令要能独立看懂。）

```bash
python scripts/gen-release-notes.py \
  --version 2.1.7 \
  --body .tmp-debug/release-notes-body-2.1.7.md \
  --out  .tmp-debug/release-notes-2.1.7.md

gh release edit v2.1.7 --notes-file .tmp-debug/release-notes-2.1.7.md
```

正文文件不用入库（放 gitignored 目录即可），正文内容以 GitHub 上的 Release 为准。

---

## IMI-LAN vX.Y.Z — 一句话主题

两三句话说明这个版本带来什么。别写「若干优化」这类无法验证的话。

### 新增：xxx

- 用户能感知到的变化，一条一句
- 说明「怎么做」而不是「改了什么类」

### 修复：xxx（#issue）

先说根因（用户能从日志/现象对上），再说怎么修的。根因讲不清楚的，说明还没修明白。

### 改进：xxx

没有新功能但影响体验的改动（性能、启动、更新链路等）。

### 已知限制

- 哪些机型/场景未经真机验证，说清判据
- 有明显的回退风险要写回退建议

### 升级说明

- **fnOS**：应用中心更新，或下载下方 `.fpk` 手动安装
- **群晖 DSM 7**：套件中心「手动安装」下方的 `.spk`
- **Android**：下载 `.apk` 覆盖安装（签名与线上一致，无需卸载）
- **Windows**：下载 `Setup-*.exe` 覆盖安装
- **macOS (Apple Silicon)**：下载 `.dmg`

安装包 SHA256 见下方 `SHA256SUMS.txt`。

<!-- 下载区由 gen-release-notes.py 追加，勿手写 -->
