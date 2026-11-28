# AGENTS.md — IMI-LAN 打包与发版规范

> 给人、也给自动化代理的操作手册。发版策略变更时先改这里，再动 CI/脚本。

## 产物的打包地与密钥（2026-11-28 定稿）

| 产物 | 打包地 | 密钥 |
|---|---|---|
| Windows EXE（Electron NSIS） | **本地** | 无（未代码签名） |
| Windows Tauri NSIS（二期启用后） | **本地** | 无 |
| 安卓 APK（arm64-v8a / x86_64） | **本地** | 本地 keystore（见下） |
| macOS DMG / fnOS fpk | CI（`v*` tag 触发） | 无 |

**原则：EXE 与 APK 一律本地打包、用本地密钥，CI 不产出、不上传这两类产物。**
- `build-release.yml` 现在只出 dmg 和 fpk（win-exe / apk job 已移除，2026-11-28）
- `build-tauri.yml` 仅 workflow_dispatch 手动触发，产物只进 artifact 不进 Release
- 上传 Release 与生成 SHA256SUMS.txt 一律本地手动执行
- tag 打上前先确认 `fpk/manifest` 版本与 tag 一致（CI 的 fpk job 有防线，本地也要自查）

## 安卓 APK 本地打包

版本来源：`fpk/manifest` 的 `version` → build.py 换算 versionCode（如 1.0.4 → 10004）。

```
python android/build.py --release [--skip-native] \
  --gradle <gradle-8.13>/bin/gradle.bat \
  --jdk C:/Users/pigstrong/.jdks/jbr-21.0.11
```

- 产物：`android/dist/imi-lan_<版本>_<abi>_release.apk`（附带 .sha256）
- 本机**没有 Go**：只有引擎补丁变更才需要编译 native；平时加 `--skip-native` 复用 `android/app/src/main/jniLibs/`（native 产物与 debug/release 无关）
- 本机**没有 gradle**：AGP 要求 ≥8.13；临时副本在 `.tmp-debug/gradle-8.13/`（gitignored），重下用华为镜像 `https://mirrors.huaweicloud.com/gradle/gradle-8.13-bin.zip`（官源仅 ~30KB/s）
- 构建时 gradle 自动把仓库根 `web/` 同步进 APK assets（改前端不用手动拷）

### APK 签名（唯一密钥，禁止更换）

- 密钥文件：`C:\Users\pigstrong\.android\debug.keystore`（凭据 `android` / `androiddebugkey` / `android`）
- 证书 SHA256：`48beaa40f54de9e6b355c55100abb040226136b171eb3d583a69e8ba4ac65cec`
- **现网所有设备（平板/手机）上已装的包都是这个证书签的；换 keystore = 所有用户只能卸载重装。** 除非密钥作废，否则不许换
- 本地签名配置：`android/keystore.properties`（gitignored，storeFile 指向密钥文件），release 构建自动使用
- 云端备份：GitHub secret `ANDROID_KEYSTORE_B64` = 密钥文件 base64。密钥丢了可从 secret 恢复；曾供 CI 签名用，apk job 移除后保留作备份
- 核对签名（APK 是 v2 签名，`keytool -printcert -jarfile` 读不了，必须用 apksigner）：

  ```
  <SDK>/build-tools/36.0.0/apksigner verify --print-certs xxx.apk
  ```

## Windows EXE 本地打包（Electron）

```
cd desktop && npm run pack:win
→ desktop/dist/IMI-LAN-Setup-<版本>-win-x64.exe
```

- vendor 四件先就位：`desktop/vendor/`（go2rtc.exe / go2rtc.yaml / qr-login.js / web）
- 改了 `web/` 后手动同步：`cp -R web desktop/vendor/web`（APK 是自动的，EXE 是手动的，别漏）
- go2rtc.exe 重编译需要 Go（本机没有；引擎补丁变更时先解决 Go，编译参数与校验同 CI dmg job 的 Prepare 步骤）
- vendor/go2rtc.yaml 里不得出现真实凭据（passToken/serviceToken/ssecurity/内网 IP），打包前自查

## 版本号改动点（发版前）

- `desktop/package.json`（+ package-lock）
- `fpk/manifest` 的 `version`（APK versionCode 与 fpk 都从它派生）
- Tauri：`tauri/src-tauri/Cargo.toml` / `tauri.conf.json` / `Cargo.lock`

## 上传 Release

```
gh release create vX.Y.Z --title "IMI-LAN vX.Y.Z" --notes < notes.md   # 已存在则跳过
gh release upload vX.Y.Z <本地产物...> --clobber
# SHA256SUMS.txt：列全所有产物后上传（或用 build-release.yml 的重算逻辑对照）
```

## 发版产物检查单

- [ ] 版本号四处已提升（desktop / fpk manifest / Tauri×3）
- [ ] APK 指纹核对 = `48beaa40…c65cec`，平板可覆盖安装
- [ ] SHA256SUMS.txt 覆盖全部产物
- [ ] 更新说明里 APK/EXE 注明构建方式（本地签名包，可直接覆盖安装）
