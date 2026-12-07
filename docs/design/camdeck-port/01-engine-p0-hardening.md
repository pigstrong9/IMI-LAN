# P0 引擎加固设计（脱敏 / H.265 / 零分配解密）

> 状态：设计完成，待实施
> 对应计划：`docs/superpowers/plans/2026-12-07-camdeck-p0-engine-hardening.md`
> 参考：CamDeck `engine_patch/go2rtc_camdeck.patch`、`new_files/internal/streams/api_race_test.go`

## 1. 目标

一次引擎补丁批次内完成三项低风险改动，解决凭据泄露、提供可用的 H.265 兼容开关、降低每帧解密分配：

1. `GET /api/config` 不再返回 `xiaomi` / `xiaomi-credentials` 的明文；`POST/PATCH` 回写时自动恢复真实值。
2. 增加 H.265 单 NALU 发包开关（CamDeck 只留了变量，实际未启用）。
3. `ReadPacket` 使用原地解密，避免每帧一次全帧分配。

三项互不依赖，可在一个补丁周期内完成并统一做真机直播回归。

## 2. 现状与关键事实

- 配置由 `qr-login.js` 写入 `go2rtc.yaml`：
  - `xiaomi:`（账号 ID → passToken）
  - `xiaomi-credentials:`（账号 ID → `{cUserId, serviceToken, ssecurity}`）
- 上游 `internal/api/config.go` 的 GET 直接返回完整 YAML；imi-lan 的 `useAppEngine.loadConfig()` 只解析 `streams` 段，因此脱敏不会影响前端。
- 上游 `pkg/h265/payloader.go` 已有 `Payloader.SkipAggregation` 字段；CamDeck 增加了全局 `DefaultSkipAggregation` 和一行赋值，但**全仓库没有任何地方把该变量置 true**（v0.4.4 已核实）。因此“移植即可修复 Android H.265”不成立，必须自己设计启用策略。
- imi-lan `xiaomi-login.patch` 已把 `PatchConfig` 改成原子写 + 0600，但没有 `WriteConfigFile0600` 公共函数；`internal/api/config.go` 仍走 0644 的 `os.WriteFile`。

## 3. 设计

### 3.1 P0-1：配置接口凭据脱敏

#### 3.1.1 补丁位置

新增独立补丁 `fpk/patches/credential-redaction.patch`，修改：

- `internal/api/config.go`
- `internal/app/config.go`（新增 `WriteConfigFile0600`）
- 新增 `internal/api/config_redact_test.go`

不要改 `xiaomi-control.patch` / `xiaomi-login.patch`，避免影响已有补丁的上下文。

#### 3.1.2 GET 脱敏

CamDeck 只脱敏 `xiaomi` 段；imi-lan 还存了 `xiaomi-credentials`，必须一起脱敏，否则 `ssecurity/serviceToken` 仍会泄露。

```go
var redactedSections = []string{"xiaomi", "xiaomi-credentials"}

func redactConfig(data []byte) []byte {
	var parsed map[string]any
	if err := yaml.Unmarshal(data, &parsed); err != nil || parsed == nil {
		return data
	}
	changed := false
	for _, section := range redactedSections {
		if value, ok := parsed[section]; ok {
			parsed[section] = redactValue(value)
			changed = true
		}
	}
	if !changed {
		return data
	}
	if out, err := yaml.Marshal(&parsed); err == nil {
		return out
	}
	return data
}

func redactValue(v any) any {
	switch typed := v.(type) {
	case map[string]any:
		out := make(map[string]any, len(typed))
		for k, child := range typed {
			out[k] = redactValue(child)
		}
		return out
	case []any:
		out := make([]any, len(typed))
		for i, child := range typed {
			out[i] = redactValue(child)
		}
		return out
	default:
		return "***REDACTED***"
	}
}
```

GET 分支：

```go
case "GET":
	data, err := os.ReadFile(app.ConfigPath)
	if err != nil {
		http.Error(w, "", http.StatusNotFound)
		return
	}
	data = redactConfig(data)
	Response(w, data, "application/yaml")
```

#### 3.1.3 POST/PATCH 恢复

顺序必须是：**先 merge/validate，再 restore，最后写盘**。PATCH 的 `mergeYAML` 会先从磁盘读真实值合并，因此 restore 要作用在合并后的结果上。

```go
func restoreRedactedConfig(existingPath string, incoming []byte) []byte {
	var newCfg map[string]any
	if err := yaml.Unmarshal(incoming, &newCfg); err != nil || newCfg == nil {
		return incoming
	}
	oldRaw, err := os.ReadFile(existingPath)
	if err != nil {
		return incoming
	}
	var oldCfg map[string]any
	if err := yaml.Unmarshal(oldRaw, &oldCfg); err != nil || oldCfg == nil {
		return incoming
	}
	changed := false
	for _, section := range redactedSections {
		newSection, ok := newCfg[section].(map[string]any)
		if !ok {
			continue
		}
		oldSection, _ := oldCfg[section].(map[string]any)
		if restoreSection(oldSection, newSection) {
			changed = true
		}
	}
	if !changed {
		return incoming
	}
	if out, err := yaml.Marshal(&newCfg); err == nil {
		return out
	}
	return incoming
}

// restoreSection 递归恢复被脱敏的叶子值；返回是否有改动。
func restoreSection(old, cur map[string]any) bool {
	changed := false
	for k, curVal := range cur {
		if curMap, ok := curVal.(map[string]any); ok {
			oldMap, _ := old[k].(map[string]any)
			if restoreSection(oldMap, curMap) {
				changed = true
			}
			continue
		}
		if curVal == "***REDACTED***" {
			if oldVal, exists := old[k]; exists {
				cur[k] = oldVal
				changed = true
			}
		}
	}
	return changed
}
```

写盘：

```go
data = restoreRedactedConfig(app.ConfigPath, data)
if err = app.WriteConfigFile0600(app.ConfigPath, data); err != nil {
	http.Error(w, err.Error(), http.StatusInternalServerError)
	return
}
```

#### 3.1.4 `WriteConfigFile0600`

从 CamDeck patch `:247-275` 移植到 `internal/app/config.go`。要点：

- `os.CreateTemp(dir, ".go2rtc-cfg-*.tmp")`，`Chmod(0600)`，写完后 `Rename`；
- 失败时回退 `os.WriteFile(path, data, 0600)` 并 `Chmod(0600)`；
- 已存在的 0644 文件在成功写后被收紧到 0600。

`PatchConfig` 已经由 `xiaomi-login.patch` 改成原子 0600，不需要再改；只需要新增助手供 `configHandler` 使用。

#### 3.1.5 测试

新增 `internal/api/config_redact_test.go`（package `api`），覆盖：

1. GET 同时脱敏 `xiaomi` 与 `xiaomi-credentials`，响应不含任何真实 token。
2. POST 把 GET 到的脱敏 YAML 原样回写，磁盘文件恢复真实值且权限 0600。
3. PATCH 只改 `streams`，回写后 `xiaomi-credentials` 仍为真实值，streams 改动生效。
4. `WriteConfigFile0600` 对已存在的 0644 文件收紧权限（可移植 CamDeck `api_race_test.go` 的同名测试）。

测试用 `t.TempDir()` + 直接设置 `app.ConfigPath`，避免污染真实配置。

> Windows 下 `os.Chmod(0600)` 语义与 Unix 不同，权限断言测试在 Windows `t.Skip`，由 Linux CI 验证；脱敏/恢复逻辑本身跨平台。

### 3.2 P0-2：H.265 单 NALU 发包开关

#### 3.2.1 引擎改动

`pkg/h265/rtp.go`：

```go
// DefaultSkipAggregation disables RFC 7798 AP (type 48) packetization when true,
// emitting single-NALU RTP packets for maximum compatibility (e.g. Android Media3 RtpH265Reader).
var DefaultSkipAggregation bool

func RTPPay(mtu uint16, handler core.HandlerFunc) core.HandlerFunc {
	...
	payloader := &Payloader{SkipAggregation: DefaultSkipAggregation}
	...
}
```

#### 3.2.2 启用方式（与 CamDeck 的差异）

新增配置段：

```yaml
h265:
  # 实验性：单 NALU 发包，提升部分 Android/Media3 客户端兼容性。默认关闭。
  skip_aggregation: false
```

在 `internal/xiaomi/xiaomi.go::Init()` 里读取并应用（该模块已是 xiaomi 相关调优的落点，避免新增包依赖）：

```go
var tuning struct {
	H265 struct {
		SkipAggregation bool `yaml:"skip_aggregation"`
	} `yaml:"h265"`
}
app.LoadConfig(&tuning)
if os.Getenv("IMI_H265_SKIP_AGG") == "1" {
	tuning.H265.SkipAggregation = true
}
h265.DefaultSkipAggregation = tuning.H265.SkipAggregation
```

Android 端如需默认开启，由 `Engine.kt` 设置 `IMI_H265_SKIP_AGG=1`（本计划不默认启用）。桌面/fnOS 通过 YAML 开关。

> 取舍：把调优放在 `internal/xiaomi` 不够“纯净”，但避免新增 `internal/h265cfg` 包和在 `main.go` 增加初始化调用；后续如出现更多 H.265 调优项，再抽独立包。

#### 3.2.3 测试

在 `pkg/h265` 新增 `skip_aggregation_test.go`：

```go
func TestPayloaderSkipAggregation(t *testing.T) {
	nalu1 := []byte{byte(NALUTypeVPS << 1), 1, 0xAA}
	nalu2 := []byte{byte(NALUTypeSPS << 1), 1, 0xBB}
	avcc := h264.JoinNALU(nalu1, nalu2)

	normal := (&Payloader{}).Payload(1200, avcc)
	require.Len(t, normal, 1)
	require.Equal(t, byte(h265NaluAggregationPacketType<<1), normal[0][0])

	skip := (&Payloader{SkipAggregation: true}).Payload(1200, avcc)
	require.Len(t, skip, 2)
	for _, p := range skip {
		require.NotEqual(t, byte(h265NaluAggregationPacketType<<1), p[0])
		require.Equal(t, byte(NALUTypeVPS<<1), p[0]) // 最后一个断言按实际 NALU 顺序调整
	}
}
```

（第二个断言建议改为分别校验 VPS/SPS 类型，避免依赖长度判断。）

### 3.3 P1-1：`DecodeInPlace`

#### 3.3.1 引擎改动

`pkg/xiaomi/crypto/crypto.go`：

- 给 `Decode` 增加 `len(src) < 8` 的长度校验；
- 新增 `DecodeInPlace`：
  - 用 `src[:8]` 作为 nonce 前 8 字节、后 4 字节补零；
  - `c.XORKeyStream(src[8:], src[8:])`；
  - 返回 `src[8:]`。
- 可选：把 `nonce12 := make([]byte, 12)` 改成栈上 `[12]byte`（CamDeck 同款，减少一次小分配）。

`pkg/xiaomi/miss/client.go::ReadPacket`：

```go
payload, err = crypto.DecodeInPlace(payload, c.key)
```

#### 3.3.2 测试

新增 `pkg/xiaomi/crypto/crypto_test.go`（若上游没有）：

1. `Encode` → `DecodeInPlace` 往返还原明文；
2. 输入短路返回错误；
3. 原地改写后原 `src` 的前 8 字节不变、后段等于明文。

> 缓冲区安全：TUTK `Session16.RecvFrameData` 已用 `bytes.Clone` 返回独立帧；CS2 `dataChannel.Push` 的弹出切片只向前消费，后续 `append` 不会回写已弹出的区间。因此原地解密不会破坏后续包。

### 3.4 补丁与构建顺序

`fpk/build.py::patch_files()` 改为显式 `PATCH_ORDER`，不再依赖文件名排序：

```python
PATCH_ORDER = [
    "xiaomi-login.patch",       # 必须第一
    "android-webrtc-net.patch", # 保持原有顺序
    "xiaomi-control.patch",     # Conn()/Sources()/SendCommand
    "credential-redaction.patch",
    "decode-inplace.patch",
    "h265-compat.patch",
    "sd-playback.patch",
    "cloud-events.patch",
    "wan-p2p-relay.patch",
]
```

未列入 `PATCH_ORDER` 的补丁按文件名追加，便于临时调试。P0 的三个新补丁互不冲突，放在 control 之后可以复用已稳定的源码上下文。

为了让引擎测试可重复，给 `fpk/build.py` 增加 `--prepare-only`：

```python
ap.add_argument("--prepare-only", action="store_true",
                help="only download/extract/apply patches, then exit (for go test)")
...
apply_patch(src)
if args.prepare_only:
    info(f"prepared {src}")
    return
```

测试命令：

```bash
python fpk/build.py --go .tmp-debug/go-portable/go/bin/go.exe --prepare-only
cd fpk/.build/go2rtc-1.10.0
../../../.tmp-debug/go-portable/go/bin/go.exe test ./internal/api ./internal/app ./pkg/h265 ./pkg/xiaomi/crypto ./pkg/xiaomi/miss
```

## 4. 验收标准

- [x] `GET /api/config` 的响应中不存在 `passToken` / `serviceToken` / `ssecurity` / `cUserId` 明文（线上实测脱敏 5 处）。
- [x] 前端“添加摄像头 / 改画质 / 删流”触发的 PATCH 不会清空凭据（Go 测试覆盖）。
- [ ] 配置文件权限为 0600；旧 0644 文件被收紧（Windows 本机 `os.Chmod` 只能到 0666，待 Linux CI/NAS 验证）。
- [ ] `h265.skip_aggregation` 打开后，RTP 包不再出现 AP(type 48)，关闭时行为与上游一致（Go 测试通过，真机 A/B 待重编 native）。
- [x] 直播无回归：NAS fpk 上 4 路 H.264 转码播放正常；H.265 原生在 Edge MSE 不可用，属浏览器限制而非本补丁。
- [x] Go 测试全绿；`python fpk/build.py --prepare-only` 可重复执行。

## 5. 风险与回滚

- 脱敏影响任何读取 `/api/config` 的第三方脚本：imi-lan 自身只解析 `streams`；文档中注明该接口不再返回凭据。
- H.265 开关默认关闭，风险可控；如真机出现花屏/卡顿，直接关闭配置即可。
- 三个改动各自独立补丁，可单独 `git revert`/移除补丁重编。

## 6. 实施结果（2026-12-07）

已上线（NAS fpk 整包热部署），相关提交：

- `caa8303` 引擎 P0：脱敏 + `DecodeInPlace` + H.265 开关
- `1fad4f0` gateway：PWA manifest/图标公开白名单
- `592506d` web：MSE SourceBuffer 生命周期修复 + 转码时强制 H.264

实测结论：

- `GET /api/config` 未登录 401；登录后凭据字段已脱敏，改画质/删流不回填空值。
- 引擎版本 1.10.0，4 路流 H.264 转码正常，headless Edge 单画面 `readyState=4`、无 Console 错误。
- Edge MSE 不支持 H.265（`hvc1/hev1=false`），这是浏览器能力限制；本项目用 ffmpeg 转 H.264 + 前端强制 AVC 规避。
- 待办：Linux 0600 权限校验；`h265.skip_aggregation` 真机 A/B；桌面 EXE/APK 同步本轮改动。
