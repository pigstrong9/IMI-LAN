# P2-3 WAN P2P / 云中继设计

> 状态：设计完成，**实施前需要产品决策**
> 对应计划：`docs/superpowers/plans/2026-12-07-camdeck-p2-wan-p2p-relay.md`
> 参考：CamDeck `new_files/pkg/xiaomi/miss/cs2/wan.go`（854 行）、patch `:565-590`、`:1149-1160`、`:1533-1600`、`:1771`

## 1. 目标与产品前提

让摄像头不在同一局域网时（4G/5G、异地 Wi‑Fi、CGNAT）仍能观看：

- 优先 **UDP 打洞直连**（`p2p`）；
- 打洞失败时可选 **小米 CS2 云中继**（`relay`）。

**前提**：当前 README 明确写“仅限局域网、无公网中转”。WAN/relay 与这条承诺冲突，实施前必须：

1. 产品明确是否提供外网观看；
2. 更新 README/隐私说明，区分“信令经过小米云”和“媒体是否经过小米中继”；
3. 默认关闭，用户显式开启才生效。

## 2. 协议事实

- 凭据来自小米云 `/v2/device/miss_get_vendor`（`support_vendors: TUTK_CS2_MTP`）：
  - `vendor.id = 4` → `cs2`；
  - `vendor_params`：`p2p_id`（打包 20 字节 UID）、`init_string`（目录服务器列表）、`crc_key`（可选混淆密钥）。
- `init_string` 用 54 字节 shuffle 表解码，目录端口 **UDP 32100**。
- 控制帧格式：`magic=0xF1` + 类型 + 长度 + body；可选 `propEncrypt` 滚动混淆。
- 目录服务器/中继服务器均为**小米官方基础设施**，不是 CamDeck 自建。

## 3. 连接流程

### 3.1 决策

```go
DialOptions(opts) {
    if LAN host 且 transport 允许:
        500ms 快速探测（有 WAN 凭据时；OS 报 no route 立即放弃）
        成功 → lan
    若有 WAN 凭据且 transport 允许:
        handshakeWAN → p2p 或 relay
}
```

`transport` 可强制 `lan|wan|p2p|relay`，默认 auto。imi-lan 通过配置门禁决定是否把 `wan` 放进 auto。

### 3.2 直连（p2p）

1. `HELLO(0x00)` → `HELLO_ACK(0x01)`：拿到客户端公网 IP:port。
2. 并行 `P2P_REQ(0x20)`（UID + 自己公网地址）和 `LIST_REQ1(0x67)`（中继列表兜底）。
3. `PUNCH_TO(0x40)`：拿到摄像头公网地址。
4. 向摄像头地址连发 `PUNCH_PKT(0x41)`，公网地址额外扫 `port-1/+1/+2`。
5. 收到摄像头 `PUNCH_PKT` 或 `P2P_RDY_UDP(0x42)` → 回 `P2P_RDY_UDP` → 直连 UDP。

### 3.3 中继（relay）

1. `LIST_REQ_ACK(0x69)`：拿到中继服务器列表。
2. 中继控制端口 `RLY_HELLO(0x70)` + `RLY_PORT(0x72)` → `RLY_PORT_ACK(0x73)`：会话端口 + 4 字节 magic。
3. 向目录服务器 `RLY_REQ(0x80)`：UID + 中继地址 + magic，邀请摄像头。
4. 向中继数据端口 `RLY_PKT(0x83)`（magic + UID）注册。
5. `RLY_RDY(0x84)` → 回 `RLY_RDY` + PING → 中继 UDP 会话。

最多尝试 3 个中继；单轮分配 ~1.2s、就绪 ~2.8s。

### 3.4 其他细节

- `NAT64`：udp4 全部 `ENETUNREACH` 时切 udp6，并用 `64:ff9b::/96` 映射 IPv4 目录服务器。
- `strictAddr`：握手后只接受对端地址的包。
- 握手完成后返回普通 `net.Conn`，现有 CS2 媒体/RDT 通道不变；`Protocol()` 报 `cs2+p2p`/`cs2+relay`。

## 4. 引擎集成设计

### 4.1 新增 `pkg/xiaomi/miss/cs2/wan.go`

整文件移植，基本不改逻辑。保留 CamDeck 版权头/注释；如有平台相关代码（`syscall`）需确认 Windows/Linux/Android 都能编译（`ENETUNREACH/EHOSTUNREACH/EAFNOSUPPORT` 在 Windows 上存在）。

### 4.2 `cs2/conn.go`

新增：

```go
type Options struct {
	Host, Transport, UID, InitString, CRCKey string
}

func DialOptions(opts Options) (*Conn, error)
```

- `Dial(host, transport)` 改为 `DialOptions(Options{Host: host, Transport: transport})` 保持兼容；
- `Conn` 增加 `mode string`，`Protocol()` 按 `p2p/relay` 返回；
- `udpConn` 增加 `strictAddr` 过滤；
- 控制消息分支跳过 `PUNCH/RLY_*` 通知（不要在 media reader 里当未知消息打印）。

### 4.3 `pkg/xiaomi/miss/client.go`

`NewClient` 的 `case "cs2"` 改为：

```go
conn, err = cs2.DialOptions(cs2.Options{
	Host:       u.Host,
	Transport:  query.Get("transport"),
	UID:        query.Get("uid"),
	InitString: query.Get("init_string"),
	CRCKey:     query.Get("crc_key"),
})
```

### 4.4 `internal/xiaomi/xiaomi.go`

- `getMissURL` 的 `vendor_params` 增加 `InitString/CRCKey`；
- `vendor.id == 1 || 4` 设置 `uid`；`vendor.id == 4` 额外设置 `init_string/crc_key`；
- `cloudRequest` 失败且不是 `xiaomi:` 前缀错误时，`CloseIdleConnections()` 后重试一次（网络切换）。

### 4.5 配置门禁（默认关闭）

新增配置：

```yaml
xiaomi:
  # 允许外网：LAN 失败后尝试 P2P 直连。默认 false。
  wan: false
  # 允许小米云中继：仅在 wan=true 时生效。默认 false。
  # 打开后，打洞失败时媒体会经过小米服务器。
  relay: false
```

`cs2.Options` 增加 `AllowWAN/AllowRelay bool`，由 `NewClient` 从配置读取（或由 URL `transport=` 覆盖）。默认：

- `wan=false`：完全保持现有 LAN 行为；
- `wan=true, relay=false`：LAN → P2P，失败即报错；
- `wan=true, relay=true`：LAN → P2P → relay。

前端可选：设置抽屉里“允许外网观看”开关（默认关），并在打开 relay 时弹出隐私提示。

## 5. 隐私与安全分析

| 模式 | 信令 | 媒体 | 对小米可见 |
|---|---|---|---|
| LAN（现状） | 仅扫码/换密钥时访问小米云 | 局域网直连 | 仅登录元数据 |
| WAN p2p | 目录服务器（小米） | 摄像头 ↔ 客户端直连 | 连接元数据、公网地址 |
| WAN relay | 目录服务器 + 中继（小米） | 摄像头 ↔ 小米中继 ↔ 客户端 | 元数据 + 流量特征；媒体仍是 MISS/ChaCha20 密文 |

- 控制帧 `propEncrypt` 只是混淆，不是加密；不要把它当安全边界。
- relay 会改变“画面不出路由器”的承诺，必须显式告知。
- 凭据仍在本地；不新增账号密码。

## 6. 测试计划

- **Go 单测**：移植 `wan_test.go`：
  - `TestDecodeInitString`
  - `TestPropCipherRoundTrip`
  - `TestPackUIDAndSockaddr`
  - `TestHandshakeWANDirectP2P`（mock 目录 + 摄像头）
  - `TestHandshakeWANCloudRelay`（mock 目录 + 中继控制/数据端口）
- **配置测试**：`wan=false` 时 `DialOptions` 不发起 WAN；`relay=false` 时 P2P 失败直接报错。
- **真机**：
  - 手机 4G/5G 热点，摄像头在家庭 LAN；
  - `transport=p2p` 验证直连；`transport=relay` 验证中继；
  - 记录握手耗时、首帧延迟、持续播放 10 分钟稳定性。
- **隐私**：抓包确认 relay 媒体经过小米中继；确认 README 文案与实际一致。

## 7. 实施门禁

1. 产品确认是否提供外网观看；若否，本设计仅归档，不实施。
2. README/隐私说明更新通过评审。
3. 默认关闭 + 显式开关 + relay 二次确认。
4. 真机 P2P/relay 验证通过后才允许进 Release。

## 8. 验收标准

- [ ] `wan=false` 时行为与现在完全一致（无新增云请求）。
- [ ] `wan=true, relay=false`：LAN 失败后 P2P 直连成功；失败有明确错误。
- [ ] `wan=true, relay=true`：P2P 失败后 relay 成功；退出后连接释放。
- [ ] `Protocol()` 正确报告 `cs2+p2p`/`cs2+relay`。
- [ ] 直播/云台/SD 回放在 WAN 模式下不回归（至少直播 + 云台）。
- [ ] 隐私文档与实际流量一致。

## 9. 风险

| 风险 | 缓解 |
|---|---|
| 小米目录/中继协议变更 | 失败回退 LAN；错误可读；不默认开启 |
| 对称 NAT/CGNAT 打洞失败 | relay 兜底（需用户同意）；或提示用 VPN |
| Windows/Android 的 syscall 差异 | CI 编译三平台；必要时平台拆分 |
| 与 SD 回放共享 `conn.go` 冲突 | WAN 补丁最后应用；逐 hunk 合并；`--prepare-only` 编译门禁 |
| 用户误以为仍是纯局域网 | 默认关闭；开启时弹窗；README 首屏说明 |
