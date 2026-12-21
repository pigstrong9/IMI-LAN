// User-facing error explanations and a sanitized, copy-paste diagnostic bundle.
// No credentials, tokens, MACs or full IPs leave the device. Stream names and
// the 4-digit DID tail are kept on purpose — they're what makes a report useful.

import { copyText, timeoutSignal } from './utils.js';
import { loadJSON } from './storage.js';
import { QR_ORIGIN } from './platform.js';
import { appVersion, updateDiagnostics } from './update.js';

const ERROR_KEY = 'imi.errors';
const LOGIN_KEY = 'imi.loginMethod';
const MAX_ERRORS = 20;

function loadString(key, fallback = '') {
  try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; }
}

export function recordLoginMethod(method) {
  try { localStorage.setItem(LOGIN_KEY, String(method || '')); } catch { /* storage may be unavailable */ }
}

export function recordError(code, extra = {}) {
  try {
    const list = loadJSON(ERROR_KEY, []);
    const item = {
      code: String(code || 'E-000'),
      at: new Date().toISOString(),
      status: Number(extra.status || 0) || undefined,
    };
    const next = [item, ...(Array.isArray(list) ? list : [])].slice(0, MAX_ERRORS);
    localStorage.setItem(ERROR_KEY, JSON.stringify(next));
  } catch { /* storage may be unavailable */ }
}

export function recentErrors() {
  const list = loadJSON(ERROR_KEY, []);
  return Array.isArray(list) ? list : [];
}

function pick(raw, status, rules, fallback) {
  const text = String(raw || '');
  const code = Number(status || (text.match(/HTTP\s+(\d{3})/i) || [])[1] || 0);
  for (const rule of rules) {
    if (rule.status && rule.status.includes(code)) return { ...rule, raw: text };
    if (rule.test && rule.test.test(text)) return { ...rule, raw: text };
  }
  return { ...fallback, raw: text };
}

const DEVICE_RULES = [
  {
    code: 'E-101', short: '云端列表暂时不可用', title: '登录成功，但设备列表读取失败',
    status: [500, 502, 503],
    reason: '本机已拿到登录凭据，但读取设备列表时云端接口连续多次返回 5xx。常见原因是厂商云端临时故障、本机到云端的网络不稳定，或新令牌刚写入引擎尚未生效。',
    steps: [
      '点「重试读取」再试一次；引擎刚重启时偶发 500 通常会在几秒内恢复',
      '确认这台机器能正常上网——读取设备列表需要访问云端，不是局域网问题',
      '一直失败就返回登录页，检查「账号区域」是否选对（中国大陆设备必须选中国大陆）',
      '仍失败请用「复制诊断信息」反馈，不要发送 go2rtc.yaml 原文',
    ],
  },
  {
    code: 'E-102', short: '没有找到摄像头', title: '该账号区域下没有可用摄像头',
    test: /404|没有可用摄像头|没有读到账号信息/i,
    reason: '账号与区域不匹配，或设备被过滤规则隐藏。门铃、喂食器等电池设备默认不显示。',
    steps: [
      '确认厂商 App 里设备在线，并且选的区域与账号注册地一致',
      '到「设置 → 其他」关掉「过滤门铃/电池设备」再看一次',
      '如果设备刚迁移过账号，先用厂商 App 确认归属，再重试',
    ],
  },
  {
    code: 'E-103', short: '引擎未就绪', title: '本地引擎还没有恢复',
    test: /引擎未恢复|引擎未就绪|failed to fetch|network/i,
    reason: '登录完成后引擎需要重启加载凭据，这段时间内接口暂时无法响应。',
    steps: [
      '等待 10 秒后点「重试读取」',
      '到「设置 → 其他」看引擎状态是否显示「已连接」',
      '一直显示连接中，请重启应用后再试',
    ],
  },
  {
    code: 'E-104', short: '登录凭据失效', title: '登录凭据已失效或过期',
    test: /401|unauthorized|token|credential|登录已失效/i,
    reason: '云端返回未授权，通常是令牌过期、在厂商 App 里改过密码，或账号在别处被踢下线。',
    steps: [
      '返回登录页，用二维码重新登录',
      '确认账号区域没有选错',
      '如果厂商 App 里刚改过密码，请重新扫码后再添加设备',
    ],
  },
];

// Stream errors that can only be fixed by re-authenticating. Kept as a named
// constant so callers never have to duplicate the Chinese/English matching.
export const AUTH_EXPIRED_CODE = 'E-203';

export function isAuthExpired(info) {
  return info?.code === AUTH_EXPIRED_CODE;
}

const ADD_RULES = [
  {
    code: 'E-110', short: '配置写入失败', title: '摄像头配置写入失败',
    reason: '设备列表读取正常，但把流配置写进引擎时失败。常见原因是配置文件不可写、磁盘空间不足，或引擎在写入瞬间重启。',
    steps: [
      '点「重试」重新写入',
      '确认安装目录有写权限、磁盘未满',
      '仍失败请用「复制诊断信息」反馈',
    ],
  },
];

const STREAM_RULES = [
  {
    code: 'E-201', short: '摄像头无响应', title: '摄像头无响应（局域网超时）',
    test: /i\/o timeout|timed? ?out|超时/i,
    reason: '引擎能连上摄像头，但指定时间内没有收到视频流。最常见的是设备与运行 IMI-LAN 的机器不在同一网段，或者 UDP 被路由器/防火墙隔离。',
    steps: [
      '确认运行 IMI-LAN 的电脑/平板/NAS 与摄像头在同一个路由器网段，不要用访客 Wi-Fi',
      '关闭路由器的「AP 隔离 / 客户端隔离」，Mesh 路由器可试着关掉「客户端漫游 / Mesh Technology」',
      '在厂商 App 里确认摄像头在线，并退出其它正在预览的播放器',
      '点卡片上的「失败」或下面的「重试」；持续失败请复制诊断信息反馈',
    ],
  },
  {
    code: 'E-202', short: '连接被摄像头中断', title: '摄像头在协商画面时主动断连',
    test: /EOF|connection reset|connection closed|closed by peer/i,
    reason: '摄像头收到拉流命令后直接关闭连接。常见于该型号的画质档位或镜头通道参数不被固件接受，或同时连接数达到上限。',
    steps: [
      '先把画质切到「流畅」再试',
      '关闭厂商 App 的实时预览和其它播放器，避免连接数争用',
      '双摄型号请反馈具体型号，我们会针对通道参数做适配',
      '仍失败请用「复制诊断信息」反馈',
    ],
  },
  {
    code: 'E-203', short: '登录凭据失效', title: '摄像头登录凭据失效',
    // 引擎侧中文文案是「登录已失效（厂商要求二次验证），请重新扫码」，
    // 纯英文正则会漏掉它并坠入 E-200 兜底，用户看不到重新登录入口。
    test: /401|unauthorized|token|credential|auth|登录已失效|二次验证|重新扫码/i,
    reason: '引擎保存的令牌已失效，通常是厂商要求二次验证（如厂商 App 改过密码、账号在别处下线或风控触发）。',
    steps: [
      '点下方「重新扫码」用二维码重新登录',
      '或到「设置 → 切换账号 / 重新登录」重新扫码',
      '重新登录后点「重新读取设备」刷新流地址',
    ],
  },
  {
    code: 'E-204', short: '浏览器无法解码', title: '当前浏览器无法解码这路画面',
    // 部分浏览器（Windows 上的 Edge / Chromium 套壳）谎报支持 H.265，
    // 协商出 hvc1 后实际解码失败，报 MEDIA_ERR_DECODE / PIPELINE_ERROR_DECODE。
    test: /codecs not matched|h265|hevc|hvc1|MEDIA_ERR_DECODE|PIPELINE_ERROR_DECODE/i,
    reason: '摄像头输出 H.265，而当前浏览器没有可用的硬件解码能力（部分浏览器会谎报支持，协商后才解码失败）。',
    steps: [
      '到「设置 → 其他」打开「H.265 转 H.264」服务端转码，让 NAS 转成浏览器能解的 H.264',
      '或把这路画质切到「流畅」，通常会改用 H.264 子码流',
      '或换用 Edge / Chrome 最新版本再试',
    ],
  },
  {
    code: 'E-205', short: '网卡枚举受限', title: '系统拒绝枚举无线网卡',
    test: /netlinkrib|permission denied/i,
    reason: '安卓系统限制应用枚举网卡信息，但本机回环播放通常不受影响。',
    steps: [
      '如果画面正常，可以忽略这条提示',
      '如果确实黑屏，先切换画质再试，并复制诊断信息反馈',
    ],
  },
  {
    code: 'E-206', short: '摄像头 P2P 失效', title: '摄像头未向云端注册 P2P 连接信息',
    test: /no p2pid allocated|reboot device|p2pid/i,
    reason: '摄像头长时间运行后，云端分配的 P2P 标识（p2pid）失效，引擎无法建立取流连接。这是设备侧状态问题，不是账号凭据或局域网配置错误。',
    steps: [
      '把这台摄像头断电 30 秒后重新上电，等 1–2 分钟再试',
      '在手机 App 里确认摄像头在线，并退出其它正在预览的播放器',
      '仍失败请用「复制诊断信息」反馈，不要发送 go2rtc.yaml 原文',
    ],
  },
];

const GENERIC_DEVICE = {
  code: 'E-100', short: '读取设备失败', title: '读取设备列表时发生未知错误',
  reason: '接口返回了无法识别的错误，需要原始错误文本才能进一步判断。',
  steps: ['点「重试读取」', '重启应用后再试', '用「复制诊断信息」反馈'],
};

const GENERIC_STREAM = {
  code: 'E-200', short: '播放失败', title: '播放器无法建立连接',
  reason: '播放器返回了无法识别的错误，需要原始错误文本才能进一步判断。',
  steps: ['点卡片上的「失败」重试', '切换画质后重试', '用「复制诊断信息」反馈'],
};

export function explainDeviceError(error) {
  const info = pick(error?.message || error, error?.status, DEVICE_RULES, GENERIC_DEVICE);
  recordError(info.code, { status: error?.status || 0 });
  return info;
}

export function explainAddError(error) {
  const info = { ...pick(error?.message || error, error?.status, ADD_RULES, ADD_RULES[0]), kind: 'config' };
  recordError(info.code, { status: error?.status || 0 });
  return info;
}

export function explainStreamError(text) {
  const info = pick(text, 0, STREAM_RULES, GENERIC_STREAM);
  return info;
}

export function recordStreamError(code) {
  recordError(code);
}

function sanitize(value) {
  return String(value ?? '')
    .replace(/xiaomi:\/\/[^@\s]+@/gi, 'xiaomi://***@')
    .replace(/([?&](?:did|user|uid|userId)=)[^&\s]+/gi, '$1***')
    .replace(/\b(\d{1,3}\.\d{1,3}\.\d{1,3})\.\d{1,3}\b/g, '$1.*')
    .replace(/\b([0-9a-f]{2}:){5}[0-9a-f]{2}\b/gi, '**:**:**:**:**:**')
    .replace(/\b(V1:|passToken=|serviceToken=|ssecurity=)[^\s&]+/gi, '$1***')
    // 本项目流名是 cam_<完整 did>（_ch2 为副镜头）；只保留后 4 位，与 ipCompareLines 口径一致
    .replace(/\bcam_(\d{5,})/g, (m, did) => `cam_***${did.slice(-4)}`);
}

// sanitize() only knows URL-shaped secrets; engines log bare values ("did 1234567890",
// account ids) too. Replace every occurrence of the values this install actually uses.
function maskKnownValues(text, values) {
  let out = String(text || '');
  for (const v of values) {
    const s = String(v ?? '');
    if (s.length >= 4) out = out.split(s).join('***');
  }
  return out;
}

function tail(text, maxLines = 200, maxChars = 30000) {
  const lines = String(text || '').split(/\r?\n/).filter(Boolean);
  let out = lines.slice(-maxLines).join('\n');
  if (out.length > maxChars) out = out.slice(-maxChars);
  return out;
}

async function getText(path, ms = 6000) {
  const res = await fetch(path, { cache: 'no-store', signal: timeoutSignal(ms) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

async function getJSON(path, ms = 6000) {
  const text = await getText(path, ms);
  try { return JSON.parse(text); } catch { return null; }
}

// 流配置里的摄像头事实：producers[0].url 形如
// xiaomi://u:cn@192.0.2.10?did=1001&model=chuangmi.camera.029a02&subtype=2
function streamFacts(streams) {
  const facts = [];
  for (const [name, item] of Object.entries(streams || {})) {
    const url = String(item?.producers?.[0]?.url || '');
    if (!/^xiaomi:\/\//i.test(url)) continue;
    const ip = (url.match(/^xiaomi:\/\/[^@]*@([^/?#]+)/i) || [])[1] || '';
    const query = new URLSearchParams(url.split('?')[1] || '');
    facts.push({ name, ip, did: query.get('did') || '', model: query.get('model') || '' });
  }
  return facts;
}

// 诊断文本会被用户原样贴到小红书/issue，IP 只保留前三段
function maskIp(ip) {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(ip) ? `${ip.split('.').slice(0, 3).join('.')}.*` : '';
}

// 日志尾巴里的网络类报错按形态计数：跨网段（路由不可达）、端口拒绝、
// 无应答（离线/被隔离）、连接中断、凭据被拒——都是"连不上"但病因不同
function logNetworkSummary(logText) {
  const patterns = [
    ['无路由(跨网段)', /no route to host|network (is )?unreachable/gi],
    ['连接被拒', /connection refused/gi],
    ['无应答超时', /i\/o timeout|timed? ?out/gi],
    ['连接中断', /\bEOF\b|connection (reset|closed)|broken pipe/gi],
    ['凭据被拒', /\b401\b|unauthorized|auth(entication)? fail/gi],
  ];
  const text = String(logText || '');
  const parts = patterns
    .map(([label, re]) => `${label}×${(text.match(re) || []).length}`)
    .filter((part) => !part.endsWith('×0'));
  return parts.length ? parts.join(' · ') : '未发现网络类错误关键词';
}

// 设备侧 P2P 注册失效：go2rtc 日志里的 "no p2pid allocated, please reboot device"
// 属于设备状态问题，单独列出，避免被误读成网络或凭据故障（旧版只会坠入 E-200）
function deviceStateSummary(logText) {
  const text = String(logText || '');
  const n = (text.match(/no p2pid allocated/gi) || []).length;
  return n
    ? `- 摄像头 P2P 标识失效（no p2pid allocated）×${n}：需断电重启摄像头，对应 E-206`
    : '- 未发现设备 P2P 异常';
}

// 流配置 IP 和云端当前 IP 对照：不一致 = 摄像头换过 IP（最容易被当成"网络坏了"）
function ipCompareLines(streams, rooms) {
  const facts = streamFacts(streams);
  if (!facts.length) return ['- 无流配置'];
  const byDid = new Map();
  for (const d of Array.isArray(rooms?.devices) ? rooms.devices : []) {
    if (d?.did) byDid.set(String(d.did), d);
  }
  return facts.map((fact, i) => {
    const tag = `${fact.model || '型号未知'}${fact.did ? `，did 尾号 ${fact.did.slice(-4)}` : ''}`;
    const cfg = maskIp(fact.ip);
    const dev = fact.did ? byDid.get(fact.did) : null;
    if (!fact.ip) return `- 流${i + 1}（${tag}）: 流配置里没有 IP，无法对照`;
    if (!cfg) return `- 流${i + 1}（${tag}）: 配置 IP 非 IPv4（已省略），无法对照`;
    if (!dev || !dev.localip) return `- 流${i + 1}（${tag}）: 配置 ${cfg}，云端未返回 localip（旧版助手/网关），无法对照`;
    const cloud = maskIp(dev.localip) || '未知';
    return dev.localip === fact.ip
      ? `- 流${i + 1}（${tag}）: 配置 ${cfg} = 云端 ${cloud}，一致`
      : `- 流${i + 1}（${tag}）: 配置 ${cfg} ≠ 云端 ${cloud}，⚠ 摄像头可能换过 IP，请点「重新读取设备」`;
  });
}

// 更新检查最近一次结果：失败时报告能说清是「被墙 / 限流 / 没版本号 / 真的最新」，
// 否则「从没见过更新提示」的用户反馈无从下手。
function updateSummary() {
  const d = updateDiagnostics();
  if (!d) return '未记录（本次启动未检查，或当前环境不支持）';
  const when = d.at ? new Date(d.at).toLocaleString('zh-CN') : '时间未知';
  if (!d.ok) return `失败 · ${d.reason || '未知原因'} · ${when}`;
  const versions = d.current ? `${d.current} → ${d.tag}` : String(d.tag || '');
  return `成功 · ${versions} · 源 ${d.source || '未知'} · ${when}`;
}

// 单路流状态行（纯函数，便于单测）。go2rtc 的 xiaomi producer 不上报 url，
// 不能把 url 缺失当成「未连接」——issue #16 里实际已收 8.8MB、协议 cs2+tcp，
// 却被写成未连接，直接误导排查方向。
export function streamStatusLine(name, item, sanitize = (s) => s) {
  const p = ((item && item.producers) || [])[0] || {};
  if (!p.protocol && !p.bytes_recv && !p.url) {
    return `- ${sanitize(name)}: 未连接`;
  }
  const bits = [p.protocol || '协议未知'];
  bits.push(p.bytes_recv ? `接收 ${p.bytes_recv}` : '暂无码率');
  if (p.url) bits.push(`源 ${sanitize(p.url)}`);
  return `- ${sanitize(name)}: ${bits.join(' / ')}`;
}

export async function buildDiagnosticReport(state) {
  const roomsQuery = new URLSearchParams({ region: state?.region || 'cn', id: state?.user || '' });
  const [apiInfo, logs, streams, health, rooms, gwLogs] = await Promise.all([
    getJSON('/api').catch(() => null),
    getText('/api/log').catch(() => ''),
    getJSON('/api/streams').catch(() => null),
    getJSON('/__imi/health').catch(() => null),
    // 云端设备快照（含当前 localip）；拿不到时 IP 对照按缺失降级，不影响其它部分
    getJSON(`${QR_ORIGIN}/rooms?${roomsQuery}`, 8000).catch(() => null),
    // 网关日志：云端设备列表 5xx 只记在网关，go2rtc 的 /api/log 看不到
    getJSON('/__imi/gateway-log').catch(() => null),
  ]);
  const gatewayLogText = [gwLogs?.qr, gwLogs?.gateway].filter(Boolean).join('\n');
  const allLogs = `${logs || ''}\n${gatewayLogText}`;
  const hasGateway = health?.service === 'imi-gateway';

  const codes = {};
  recentErrors().forEach((e) => { codes[e.code] = (codes[e.code] || 0) + 1; });
  const counts = Object.entries(codes).map(([code, n]) => `${code}×${n}`).join(', ') || '无';
  const streamNames = Object.keys(streams || {});
  const secretValues = [
    state?.user,
    ...streamFacts(streams).map((f) => f.did),
    ...(Array.isArray(rooms?.devices) ? rooms.devices.map((d) => d?.did) : []),
  ];
  const streamLines = streamNames.length
    ? streamNames.map((name) => streamStatusLine(name, streams[name], sanitize)).join('\n')
    : '- 无流配置';

  return [
    '## 诊断信息（已自动脱敏）',
    `- 生成时间：${new Date().toLocaleString('zh-CN')}`,
    `- 应用版本：${sanitize(appVersion()) || '未知'}`,
    `- 更新检查：${updateSummary()}`,
    `- 运行形态：${typeof window !== 'undefined' && window.IMIAndroid ? '安卓 APK' : '桌面 / 网页'}`,
    `- 引擎：GO2RTC ${sanitize(apiInfo?.version || state?.engine || '未知')}（${state?.engineOK ? '已连接' : '未连接'}）`,
    `- 账号区域：${sanitize(state?.region || '未知')}`,
    `- 登录方式：${loadString(LOGIN_KEY, '') || '未记录'}`,
    `- 网关：${hasGateway ? '是' : '否'}`,
    `- 最近错误码：${counts}`,
    '',
    '### 流状态',
    streamLines,
    '',
    '### 网络错误分布（最近日志）',
    logNetworkSummary(allLogs),
    '',
    '### 设备状态（最近日志）',
    deviceStateSummary(allLogs),
    '',
    '### 网关日志（最近，已脱敏）',
    ...(hasGateway
      ? (gatewayLogText
        ? ['```text', tail(sanitize(maskKnownValues(gatewayLogText, secretValues))), '```']
        : ['- 网关已连接，但未读到日志文件（qr-login.log / gateway.log）'])
      : ['- 当前无网关，跳过']),
    '',
    '### 流 IP 对照（流配置 vs 云端当前）',
    ...ipCompareLines(streams, rooms),
    '',
    '### 最近日志（最多 200 行）',
    '```text',
    tail(sanitize(maskKnownValues(logs, secretValues))),
    '```',
    '',
    '> 发 issue 时可直接粘贴本段；请勿另外附 go2rtc.yaml 原文。',
  ].join('\n');
}

function showManualCopy(text, toast) {
  document.querySelector('.manual-copy')?.remove();
  const wrap = document.createElement('div');
  wrap.className = 'manual-copy';
  const label = document.createElement('p');
  label.textContent = '浏览器禁止自动复制，文本已选中，请按 Ctrl+C（手机上长按选择「复制」）';
  const area = document.createElement('textarea');
  area.value = text;
  area.readOnly = true;
  const close = document.createElement('button');
  close.type = 'button';
  close.textContent = '关闭';
  close.onclick = () => wrap.remove();
  wrap.append(label, area, close);
  document.body.appendChild(wrap);
  area.focus();
  area.select();
  toast('请手动复制已选中的诊断信息', true);
}

export async function copyDiagnostic(state, toast) {
  toast('正在生成诊断信息…');
  try {
    const text = await buildDiagnosticReport(state);
    const ok = await copyText(text);
    if (ok) toast('已复制诊断信息');
    else showManualCopy(text, toast);
    return ok;
  } catch (e) {
    toast('生成诊断信息失败：' + (e?.message || '未知错误'), true);
    return false;
  }
}
