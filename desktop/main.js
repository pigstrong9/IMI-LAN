const { app, BrowserWindow, Tray, Menu, dialog, shell, screen, ipcMain, nativeImage } = require('electron');
const { spawn, execFile, execFileSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const { createFirewall, psQuote, RULE_NAMES } = require('./firewall');

const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';
// Windows：资源在 exe 旁边；macOS：资源在 .app 包内 Contents/Resources，日志写到 ~/Library/Logs
const ROOT = app.isPackaged
  ? (IS_MAC ? process.resourcesPath : path.dirname(process.execPath))
  : path.resolve(__dirname, '..');
const LOG_DIR = app.isPackaged
  ? (IS_MAC ? app.getPath('logs') : path.dirname(process.execPath))
  : __dirname;
// 桌面版不启动 imi-gateway：网页和云台接口（/ptz、/ptz/spec）都由打了
// xiaomi-control 补丁的 go2rtc 直接提供，所以引擎必须带补丁重新编译。
const ENGINE = path.join(ROOT, IS_WIN ? 'go2rtc.exe' : 'go2rtc');
// .app 包内是只读的、升级时会被整个替换，可写配置必须放到用户目录
// （Windows 便携版仍是 exe 旁边的 go2rtc.yaml，行为不变）
const DATA_DIR = app.isPackaged && IS_MAC ? app.getPath('userData') : ROOT;
const CONFIG = path.join(DATA_DIR, 'go2rtc.yaml');
const QR_SCRIPT = path.join(ROOT, 'qr-login.js');

// go2rtc 的 api/rtsp/webrtc 都只听 127.0.0.1，但小米 cs2 协议要绑 0.0.0.0
// 的临时 UDP 端口收摄像头回包。首次监听时 Windows 会弹带「专用网络 / 公用
// 网络」勾选框的安全警报；用户少勾一个，或者点「取消」时 Windows 会自动写
// 一条阻止规则（阻止优先于允许），之后摄像头就一直超时。
//
// 规则按程序绝对路径记录，换安装目录旧规则就失效，所以统一自检 + 重写。
// profile=any：很多家用 Wi-Fi 被 Windows 标成「公用网络」，只放专用等于没放；
// remoteip=localsubnet：只允许当前局域网入站，公网仍不可达。
const FIREWALL = createFirewall({
  rules: [
    { name: RULE_NAMES.engine, program: ENGINE },
    { name: RULE_NAMES.app, program: process.execPath },
  ],
});

// `IMI-LAN.exe --check-firewall`：安装器用它判断是否还需要提权。
// 退出码 0 = 两条规则都齐全；非 0 = 需要 --fix-firewall。和启动自检共用
// 同一套 PowerShell，避免安装器另写一份逻辑（之前 netsh show 的非法过滤
// 参数就是两边一起写错的）。
if (process.argv.includes('--check-firewall')) {
  const state = FIREWALL.check();
  try {
    // 同步写：后面立刻 app.exit，异步 append 可能来不及落盘
    const stamp = new Date().toLocaleString('zh-CN', { hour12: false });
    const detail = state.ready ? 'ok' : `failed (${state.issues.join(',') || 'unknown'})`;
    fs.appendFileSync(path.join(LOG_DIR, 'helper.log'), `[${stamp}] firewall: check ${detail}\n`, 'utf8');
  } catch {}
  app.exit(state.ready ? 0 : 1);
}

// `IMI-LAN.exe --fix-firewall`：安装器或托盘通过 UAC 拉起的提权副本。
// 只写防火墙规则就退出，不建窗口、不碰配置；必须放在单实例锁之前，
// 否则提权副本会和正在运行的实例抢锁而被直接退出。
if (process.argv.includes('--fix-firewall')) {
  const ok = FIREWALL.fix();
  try {
    // 同步写：后面立刻 app.exit，异步 append 可能来不及落盘
    const stamp = new Date().toLocaleString('zh-CN', { hour12: false });
    fs.appendFileSync(path.join(LOG_DIR, 'helper.log'), `[${stamp}] firewall: elevated fix ${ok ? 'ok' : 'failed'}\n`, 'utf8');
  } catch {}
  app.exit(ok ? 0 : 1);
}

// 单实例锁必须早于任何配置文件读写：否则第二个实例被拒绝前，已经和运行中的
// 引擎/助手一起改过 go2rtc.yaml，存在互相覆盖的窗口。
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) app.exit(0);

// 首次运行：建日志目录，并把包内的默认配置复制到可写目录
function ensureDataDir() {
  try { fs.mkdirSync(LOG_DIR, { recursive: true }); } catch {}
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch {}
  try {
    if (fs.existsSync(CONFIG)) return;
    const seed = ['go2rtc.yaml', 'go2rtc.yaml.example']
      .map(name => path.join(ROOT, name))
      .find(file => fs.existsSync(file));
    if (seed && path.resolve(seed) !== path.resolve(CONFIG)) {
      fs.copyFileSync(seed, CONFIG);
    }
  } catch {}
}
if (gotLock) ensureDataDir();

function readApiPort() {
  try {
    const lines = fs.readFileSync(CONFIG, 'utf8').split(/\r?\n/);
    let inApi = false;
    for (const line of lines) {
      if (/^api:\s*$/.test(line)) { inApi = true; continue; }
      if (inApi && /^\S/.test(line)) break;
      if (!inApi) continue;
      const m = line.match(/^\s+listen:\s*"[^"]*:(\d+)"/);
      if (m) return Number(m[1]);
    }
  } catch {}
  return 0;
}

function migrateLegacyApiPort() {
  try {
    const text = fs.readFileSync(CONFIG, 'utf8');
    if (!/listen:\s*"127\.0\.0\.1:1984"/.test(text)) return;
    const next = text.replace(/listen:\s*"127\.0\.0\.1:1984"/, 'listen: "127.0.0.1:19840"');
    // 带 PID：go2rtc 自己写配置时也用 <config>.tmp，避免互相覆盖
    const tmp = `${CONFIG}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, next, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, CONFIG);
  } catch {}
}

// 旧版的 1984 可能被远程/串流软件占用，升级时自动迁到 19840
if (gotLock) migrateLegacyApiPort();
const API_PORT = readApiPort() || 19840;
const API_URL = `http://127.0.0.1:${API_PORT}`;
const QR_PORT = 19841;
const PROBE = process.argv.includes('--probe');

function appUrl() {
  return `${API_URL}/?app=1&appVer=${encodeURIComponent(app.getVersion())}${ctlPort ? `&ctl=${ctlPort}&ct=${ctlToken}` : ''}&t=${Date.now()}`;
}

// 引擎未就绪时先给窗口一个轻量加载页：用户点图标立刻有反馈，
// 而不是等 20 秒白屏后才出现窗口。
function loadingPage() {
  const html = '<!doctype html><meta charset="utf-8">'
    + '<body style="margin:0;height:100vh;display:grid;place-items:center;'
    + 'background:#0b0f14;color:#8ea2b6;font:14px \'Microsoft YaHei\',system-ui,sans-serif">'
    + '正在启动本机引擎…</body>';
  return 'data:text/html;charset=utf-8,' + encodeURIComponent(html);
}

function loadApp() {
  if (!win || win.isDestroyed()) return;
  win.webContents.loadURL(appUrl());
}

function logHelper(message) {
  try {
    const stamp = new Date().toLocaleString('zh-CN', { hour12: false });
    // 异步写：同步 append 会卡住 Electron 主线程
    fs.appendFile(path.join(LOG_DIR, 'helper.log'), `[${stamp}] ${message}\n`, 'utf8', () => {});
  } catch {}
}

// 启动自检 / 提权修复的同步入口。实现见 firewall.js：用 PowerShell
// Get-NetFirewallRule 结构化比对，不解析本地化文本，也不使用 netsh show
// 不支持的 program/action/enable 过滤参数。
function firewallReady() {
  if (!IS_WIN) return true;
  return FIREWALL.ready();
}

// 普通权限改不了防火墙：用 UAC 拉起自己的 --fix-firewall 副本，等它跑完
// 再以规则实际状态为准（用户取消授权时 PowerShell 会报错，不能只看退出码）。
function elevateFirewallFix() {
  return new Promise(resolve => {
    if (!IS_WIN) return resolve(true);
    const script = 'Start-Process -FilePath ' + psQuote(process.execPath)
      + ' -ArgumentList ' + psQuote('--fix-firewall')
      + ' -Verb RunAs -Wait';
    execFile('powershell.exe', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-Command', script,
    ], { windowsHide: true }, () => resolve(firewallReady()));
  });
}

// 引擎启动前跑：规则没写好先问用户，避免 go2rtc 一起来就弹那个勾选框。
// 安装器是用 ExecShell 异步拉起提权副本的，落盘前应用可能已经启动；这里
// 最多等 3 秒，免得用户刚在安装向导里点完授权又被问一次。
// 用户选择跳过就记住，不再每次启动都打扰；托盘里始终保留手动修复入口。
async function waitFirewall(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let state = { ready: false, issues: ['timeout'] };
  do {
    state = FIREWALL.check();
    if (state.ready) return true;
    await new Promise(resolve => setTimeout(resolve, 300));
  } while (Date.now() < deadline);
  logHelper(`firewall: not ready (${state.issues.join(',') || 'unknown'})`);
  return false;
}

async function ensureFirewall() {
  if (!IS_WIN || !app.isPackaged) return;
  if (await waitFirewall(3000)) {
    if (prefs.firewallPromptFor) {
      delete prefs.firewallPromptFor;
      savePrefs();
    }
    return;
  }
  if (prefs.firewallPromptFor === ENGINE) return;
  const options = {
    type: 'info',
    title: 'IMI-LAN',
    message: '需要放行局域网，摄像头才能回传画面',
    detail: 'Windows 防火墙默认会拦截摄像头发回的视频数据。点「自动设置」会请求一次管理员授权，'
      + '为 IMI-LAN 添加仅限当前局域网的入站规则，不改动其他程序。\n\n'
      + '选择「稍后」时系统可能弹出防火墙提示——请把所有网络类型都勾上，否则摄像头仍会连不上。',
    buttons: ['自动设置', '稍后'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  };
  const parent = win && !win.isDestroyed() && win.isVisible() ? win : null;
  const { response } = parent
    ? await dialog.showMessageBox(parent, options)
    : await dialog.showMessageBox(options);
  if (response !== 0) {
    prefs.firewallPromptFor = ENGINE;
    savePrefs();
    logHelper('firewall: user skipped');
    return;
  }
  const ok = await elevateFirewallFix();
  logHelper(`firewall: repair ${ok ? 'ok' : 'failed'}`);
  if (!ok) {
    dialog.showMessageBox({
      type: 'warning',
      title: 'IMI-LAN',
      message: '防火墙规则没有写入成功',
      detail: '管理员授权可能被取消，或被安全软件拦截。可以稍后从托盘菜单「修复网络权限（管理员）」重试。',
      buttons: ['知道了'],
      noLink: true,
    });
  }
}

// 摄像头是 H.265，尽量走平台硬件解码
app.commandLine.appendSwitch('enable-features', 'PlatformHEVCDecoderSupport');

let win = null;
let engineUp = false;
let tray = null;
let engine = null;
let engineOwned = false;
let engineChecking = false;
let helper = null;
let helperOwned = false;
let helperStarting = false;
let helperStopping = false;
let helperRetry = 0;
let helperSince = 0;
let quitting = false;

// 助手异常退出后的重试间隔（退避封顶），避免每几秒 spawn 一次
const HELPER_RETRY_MS = [3000, 10000, 30000];

const sleep = ms => new Promise(r => setTimeout(r, ms));

function portOpen(port) {
  return new Promise(resolve => {
    const sock = net.connect({ host: '127.0.0.1', port });
    const done = ok => {
      try { sock.destroy(); } catch {}
      resolve(ok);
    };
    sock.setTimeout(800, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

function portPid(port) {
  try {
    if (IS_WIN) {
      const out = execFileSync('netstat', ['-ano', '-p', 'tcp'], {
        encoding: 'utf8',
        windowsHide: true,
      });
      for (const line of out.split(/\r?\n/)) {
        if (line.includes(':' + port) && /LISTENING/i.test(line)) {
          const parts = line.trim().split(/\s+/);
          const pid = parseInt(parts[parts.length - 1], 10);
          if (pid) return pid;
        }
      }
      return 0;
    }
    // macOS / Linux：只认监听该端口的进程
    const out = execFileSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], { encoding: 'utf8' });
    const pid = parseInt(out.trim().split(/\s+/)[0], 10);
    return Number.isFinite(pid) ? pid : 0;
  } catch {}
  return 0;
}

// 端口可能被无关服务接手（当初就是因为 1984 被串流软件占用才迁到 19840）。
// 杀之前必须确认这个 PID 真的是 go2rtc，不能按端口盲杀。
function pidIsEngine(pid) {
  if (!pid) return false;
  try {
    if (IS_WIN) {
      const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
        encoding: 'utf8',
        windowsHide: true,
      });
      return /go2rtc/i.test(out);
    }
    const out = execFileSync('ps', ['-p', String(pid), '-o', 'comm='], { encoding: 'utf8' });
    return /go2rtc/i.test(out);
  } catch {
    return false;
  }
}

function killPortOwner() {
  const pid = portPid(API_PORT);
  if (!pidIsEngine(pid)) return;
  try {
    if (IS_WIN) execFileSync('taskkill', ['/PID', String(pid), '/F'], { windowsHide: true });
    else process.kill(pid, 'SIGTERM');
  } catch {}
}

// go2rtc 的 /api 会返回带 version 的 JSON；只认这个形状，避免把占用同端口的
// 任意本地服务当成引擎载入带 preload 的主窗口（ND-10）。
function engineApiOk(port) {
  return new Promise(resolve => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api', timeout: 1500 }, res => {
      if (res.statusCode !== 200) { res.resume(); resolve(false); return; }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { if (body.length < 4096) body += c; });
      res.on('end', () => {
        try {
          const info = JSON.parse(body);
          resolve(!!info && typeof info === 'object' && typeof info.version === 'string');
        } catch { resolve(false); }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}

function httpOk(url) {
  return new Promise(resolve => {
    const req = http.get(url, res => {
      res.resume();
      resolve(res.statusCode >= 200 && res.statusCode < 500);
    });
    req.setTimeout(1500, () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
  });
}

// 页面通过 URL 里的 ctl 端口按需唤醒二维码助手：只有扫码登录、读设备、
// 手动刷新房间时才拉起，空闲 5 分钟后助手自己退出，平时不占那 70MB。
let ctlPort = 0;
let ctlToken = '';
function startControl() {
  return new Promise(resolve => {
    const origin = new URL(API_URL).origin;
    // 无 Origin 的请求（curl / 本机其它进程 / 无 Sec-Fetch 的旧客户端）也能触发
    // wake/sleep，所以再加一次性令牌：只有主窗口页面（URL 里带 ?ctl=<port>&ct=<token>）知道它。
    ctlToken = crypto.randomBytes(16).toString('hex');
    const srv = http.createServer(async (req, res) => {
      const from = req.headers.origin;
      if (from && from !== origin) {
        res.writeHead(403);
        res.end();
        return;
      }
      let got = '';
      try { got = new URL(req.url, origin).searchParams.get('ct') || ''; } catch { /* noop */ }
      if (!got || got !== ctlToken) {
        res.writeHead(403);
        res.end();
        return;
      }
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Cache-Control', 'no-store');
      let pathname = '';
      try { pathname = new URL(req.url, origin).pathname; } catch {}
      try {
        if (pathname === '/helper/wake') {
          await startHelper();
          res.end(await portOpen(QR_PORT) ? 'ok' : 'fail');
        } else if (pathname === '/helper/sleep') {
          stopHelper();
          res.end('ok');
        } else {
          res.writeHead(404);
          res.end();
        }
      } catch (e) {
        res.writeHead(500);
        res.end(String(e.message || e));
      }
    });
    srv.on('error', () => resolve(false));
    srv.listen(0, '127.0.0.1', () => {
      ctlPort = srv.address().port;
      resolve(true);
    });
  });
}

async function waitEngine(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await engineApiOk(API_PORT)) return true;
    await sleep(500);
  }
  return false;
}

// 引擎日志按 1MB 轮转：便携版目录不会因为反复重启无限增长
function rotateLog(file, max) {
  try {
    if (!fs.existsSync(file) || fs.statSync(file).size <= max) return;
    const bak = file + '.1';
    try { fs.rmSync(bak, { force: true }); } catch {}
    fs.renameSync(file, bak);
  } catch {}
}

function spawnEngine() {
  const logPath = path.join(LOG_DIR, 'engine.log');
  rotateLog(logPath, 1024 * 1024);
  const log = fs.openSync(logPath, 'a');
  try {
    engine = spawn(ENGINE, ['-config', CONFIG], {
      cwd: ROOT,
      windowsHide: true,
      stdio: ['ignore', log, log],
    });
  } finally {
    // 子进程已经继承了这个句柄，父进程再留着只会让每次重启多泄漏一个 fd
    try { fs.closeSync(log); } catch {}
  }
  engineOwned = true;
  engine.on('exit', () => {
    engine = null;
    engineUp = false;
    if (quitting || !engineOwned) return;
    // 自己启动的引擎异常退出时自动拉起；如果二维码助手已经重启了引擎，则接管并刷新页面
    setTimeout(async () => {
      if (quitting || engine || engineChecking) return;
      if (await portOpen(API_PORT)) {
        engineOwned = false;
        engineUp = true;
        loadApp();
        return;
      }
      spawnEngine();
      const ok = await waitEngine(20000);
      engineUp = ok;
      if (ok) loadApp();
    }, 2000);
  });
}

async function startEngine() {
  if (await portOpen(API_PORT)) {
    // 端口上必须是 go2rtc（/api 返回带 version 的 JSON），否则按端口占用处理
    if (!(await engineApiOk(API_PORT))) {
      dialog.showErrorBox('端口被占用', `端口 ${API_PORT} 已被其他程序占用，无法启动引擎。请关闭该程序后重启 IMI-LAN。`);
      return false;
    }
    engineOwned = false;
    engineUp = true;
    return true;
  }
  if (!fs.existsSync(ENGINE)) {
    dialog.showErrorBox('找不到 go2rtc 引擎', IS_WIN ? '请把 Electron 应用放在 imi-lan 目录内。' : '应用安装不完整，请重新下载 DMG。');
    return false;
  }
  spawnEngine();
  const ok = await waitEngine(20000);
  engineUp = ok;
  if (!ok) {
    dialog.showErrorBox('引擎启动失败', '请检查 go2rtc 配置' + (IS_WIN ? '，或运行「启动监控.bat」。' : '，日志见 ~/Library/Logs/IMI-LAN。'));
  }
  return ok;
}

async function restartEngine() {
  engineChecking = true;
  try {
    if (engineOwned && engine) {
      try { engine.kill(); } catch {}
      engine = null;
    } else {
      killPortOwner();
    }
    for (let i = 0; i < 40; i++) {
      if (!(await portOpen(API_PORT))) break;
      await sleep(250);
    }
    if (await portOpen(API_PORT)) {
      // 端口没释放就 spawn 会 bind 失败，且 waitEngine 会被旧引擎的 /api 应答骗过「重启成功」
      logHelper(`restartEngine: port ${API_PORT} still open after kill, abort`);
      engineUp = false;
      return false;
    }
    spawnEngine();
    const ok = await waitEngine(20000);
    engineUp = ok;
    if (ok) loadApp();
    return ok;
  } finally {
    engineChecking = false;
  }
}

// 引擎兜底看门狗：扫码登录后引擎由二维码助手重启（归助手所有），
// 桌面版的 exit 监听管不到它。引擎无论被谁拉起，一旦退出且端口空了，
// 这里兜底接管重启，避免出现"引擎未启动"却没人救的局面。
async function watchEngine() {
  if (quitting || engine || engineChecking) return;
  engineChecking = true;
  try {
    if (await portOpen(API_PORT)) return;
    logHelper('engine watchdog: port closed, respawning engine');
    spawnEngine();
    const ok = await waitEngine(20000);
    engineUp = ok;
    if (ok) loadApp();
  } finally {
    engineChecking = false;
  }
}

function stopEngine() {
  engineUp = false;
  if (engineOwned && engine) {
    try { engine.kill(); } catch {}
    engine = null;
  }
  // 助手可能重启过引擎（engineOwned=false），退出时也要按端口把它收掉，
  // 否则托盘退出后引擎还常驻占着端口和摄像头连接。只杀确认是 go2rtc 的 PID。
  killPortOwner();
}

async function waitHelper(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await portOpen(QR_PORT)) return true;
    await sleep(250);
  }
  return false;
}

async function startHelper() {
  // 守卫必须在 await 之前置位：portOpen 最长要等 800ms，
  // 期间其他调用如果只看 helperStarting 会重复 spawn。
  if (quitting) return;
  if (helper) {
    if (await portOpen(QR_PORT)) return;
    await waitHelper(3000);
    return;
  }
  if (helperStarting) {
    await waitHelper(15000);
    return;
  }
  helperStarting = true;
  helperStopping = false;
  try {
    if (await portOpen(QR_PORT)) {
      helperRetry = 0;
      return;
    }
    if (!fs.existsSync(QR_SCRIPT)) return;
    // 用 Electron 自带 Node 运行，打包后也不需要用户安装 Python
    const child = spawn(process.execPath, [QR_SCRIPT], {
      cwd: ROOT,
      windowsHide: true,
      stdio: 'ignore',
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        // 助手默认找 go2rtc.exe，mac 包里的引擎叫 go2rtc，这里显式指定
        IMI_GO2RTC_BIN: ENGINE,
        IMI_LOG_DIR: LOG_DIR,
        // mac 的配置在用户目录，不传的话助手会写回只读的 .app 包内
        IMI_CONFIG: CONFIG,
        // 桌面版按需唤醒：空闲 5 分钟自行退出，不再常驻
        IMI_HELPER_IDLE_MS: '300000',
      },
    });
    helper = child;
    helperOwned = true;
    helperSince = Date.now();
    child.on('exit', code => {
      if (helper === child) helper = null;
      if (quitting || helperStopping) return;
      // 空闲自退是正常结束，不要重拉
      if (code === 0) {
        helperRetry = 0;
        return;
      }
      // 端口被旧助手占用、脚本报错等情况会让助手启动后立刻退出。
      // 稳定运行超过 30 秒后重置退避；否则按 3s→10s→30s 重试并留日志。
      if (Date.now() - helperSince > 30000) helperRetry = 0;
      const delay = HELPER_RETRY_MS[Math.min(helperRetry, HELPER_RETRY_MS.length - 1)];
      helperRetry += 1;
      logHelper(`helper exited, retry in ${delay}ms`);
      setTimeout(() => { startHelper().catch(() => {}); }, delay);
    });
    // 冷启动助手要走 Electron Node 模式 + 首个网络请求，5 秒经常不够，
    // 前端会误报“唤醒失败”，其实稍后就绪了。
    await waitHelper(15000);
  } catch (e) {
    logHelper(`helper spawn failed: ${e.message}`);
  } finally {
    helperStarting = false;
  }
}

function stopHelper() {
  helperStopping = true;
  if (helperOwned && helper) {
    try { helper.kill(); } catch {}
    helper = null;
  }
}

function showWindow() {
  if (!win) {
    createWindow();
    if (engineUp) loadApp();
    return;
  }
  cancelRelease();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function statePath() {
  return path.join(app.getPath('userData'), 'window-state.json');
}

function prefsPath() {
  return path.join(app.getPath('userData'), 'prefs.json');
}

let prefs = {};
function loadPrefs() {
  try { prefs = JSON.parse(fs.readFileSync(prefsPath(), 'utf8')); } catch { prefs = {}; }
}
function savePrefs() {
  try { fs.writeFileSync(prefsPath(), JSON.stringify(prefs)); } catch {}
}

// 关窗后闲置一段时间直接销毁窗口：Chromium 的解码帧池和渲染内存只有重建窗口
// 才彻底归还。再开窗口会重建（重新加载页面、重连摄像头，约 1~2 秒）。
const IDLE_RELEASE_MS = 10 * 60 * 1000;
let releaseTimer = 0;

function cancelRelease() {
  clearTimeout(releaseTimer);
  releaseTimer = 0;
}

function scheduleRelease() {
  cancelRelease();
  if (prefs.releaseWindow === false) return;
  releaseTimer = setTimeout(() => {
    releaseTimer = 0;
    if (!win || win.isDestroyed() || win.isVisible()) return;
    saveWindowState();
    win.removeAllListeners('close');
    win.destroy();
    win = null;
  }, IDLE_RELEASE_MS);
}

function loadWindowState() {
  try {
    return JSON.parse(fs.readFileSync(statePath(), 'utf8'));
  } catch {
    return {};
  }
}

function saveWindowState() {
  if (!win || win.isDestroyed() || win.isMinimized()) return;
  try {
    const b = win.getNormalBounds();
    fs.writeFileSync(statePath(), JSON.stringify({
      ...b,
      maximized: win.isMaximized(),
      fullscreen: win.isFullScreen(),
    }));
  } catch {}
}

function onScreen(b) {
  return screen.getAllDisplays().some(d => {
    const a = d.workArea;
    return b.x < a.x + a.width && b.x + b.width > a.x
      && b.y < a.y + a.height && b.y + b.height > a.y;
  });
}

// 主窗口永远留在 LAN 页面：外链交给系统浏览器。同一 URL 1 秒内只开一次 ——
// window.open 被 setWindowOpenHandler 拒绝后，网页会退回 location.href，
// 两次都会经过这里，不去重会连开两个浏览器标签。
let lastExternal = { url: '', at: 0 };
function openExternal(url) {
  if (!/^https?:/i.test(url)) return;
  const now = Date.now();
  if (lastExternal.url === url && now - lastExternal.at < 1000) return;
  lastExternal = { url, at: now };
  shell.openExternal(url);
}

function sameAppOrigin(url) {
  try {
    return new URL(url).origin === new URL(API_URL).origin;
  } catch {
    return false;
  }
}

// 网页自绘窗口按钮的 IPC：只在这里注册一次，createWindow 可能被托盘反复调用。
// 最大化状态变化推给网页，让按钮图标跟着切。
// 只接受主窗口自己的框架发来的消息：iframes / 被劫持的子框架不应能关窗、提权修防火墙。
function fromMainFrame(ev) {
  try {
    if (!win || ev.sender !== win.webContents) return false;
    const frame = ev.senderFrame;
    if (!frame) return false;
    // 顶层框架的 parent 为 null
    return !frame.parent;
  } catch {
    return false;
  }
}

ipcMain.on('win:minimize', (ev) => { if (fromMainFrame(ev)) win?.minimize(); });
ipcMain.on('win:maximize', (ev) => {
  if (!fromMainFrame(ev) || !win) return;
  if (win.isMaximized()) win.unmaximize(); else win.maximize();
});
ipcMain.on('win:close', (ev) => { if (fromMainFrame(ev)) win?.close(); });
ipcMain.handle('win:isMaximized', () => !!win?.isMaximized());
// E-201 引导弹窗里的「修复网络权限」按钮：网页只能经 preload 触发，实际
// 还是走同一个 UAC 提权副本，失败时返回 false 让页面给出提示。
ipcMain.handle('win:repairFirewall', async (ev) => {
  if (!fromMainFrame(ev)) throw new Error('forbidden');
  if (!IS_WIN || !app.isPackaged) return false;
  const ok = await elevateFirewallFix();
  logHelper(`firewall: page repair ${ok ? 'ok' : 'failed'}`);
  if (ok && prefs.firewallPromptFor) {
    delete prefs.firewallPromptFor;
    savePrefs();
  }
  return ok;
});

function createWindow() {
  const saved = loadWindowState();
  const opts = {
    width: saved.width || 1440,
    height: saved.height || 900,
    show: false,
    // 去掉原生标题栏和菜单：顶栏由网页自绘，颜色跟 UI 走，按 Alt 也不会再弹出 File/Edit/...
    frame: false,
    backgroundColor: '#0b0f14',
    title: 'IMI-LAN',
    icon: path.join(__dirname, 'assets', 'icon.png'),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      preload: path.join(__dirname, 'preload.js'),
    },
  };
  if (Number.isFinite(saved.x) && Number.isFinite(saved.y) && onScreen(saved)) {
    opts.x = saved.x;
    opts.y = saved.y;
  }

  win = new BrowserWindow(opts);
  cancelRelease();
  if (saved.maximized) win.maximize();
  if (saved.fullscreen) win.setFullScreen(true);
  win.once('ready-to-show', () => win.show());
  // 先显示加载页；引擎就绪后由 loadApp() 导航到应用。
  // 应用版本（package.json 的 version）在 appUrl() 里注入，供网页静默检查更新。
  win.loadURL(loadingPage());
  // 网页里的外链（检查更新 / 关于页）只交给系统浏览器，主窗口不能被导航走。
  // window.open 被拒后网页会退回 location.href，will-navigate 再接一层。
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (sameAppOrigin(url)) return { action: 'allow' };
    openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (ev, url) => {
    if (sameAppOrigin(url)) return;
    ev.preventDefault();
    openExternal(url);
  });
  win.on('close', ev => {
    saveWindowState();
    if (quitting) return;
    ev.preventDefault();
    win.hide();
    scheduleRelease();
  });
  win.on('closed', () => { win = null; });
  win.on('resize', scheduleSave);
  win.on('move', scheduleSave);
  win.on('maximize', () => {
    scheduleSave();
    win.webContents.send('win:maximized', true);
  });
  win.on('unmaximize', () => {
    scheduleSave();
    win.webContents.send('win:maximized', false);
  });
  win.on('enter-full-screen', scheduleSave);
  win.on('leave-full-screen', scheduleSave);
}

let saveTimer = 0;
function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveWindowState, 400);
}

function createTray() {
  // macOS 菜单栏图标必须是单色模板（黑+透明），系统按菜单栏明暗自动反色；
  // 用彩色带底色的 icon-32.png 会和旁边其它 App 的白色剪影图标格格不入。
  const icon = IS_MAC
    ? nativeImage.createFromPath(path.join(__dirname, 'assets', 'trayTemplate.png'))
    : path.join(__dirname, 'assets', 'icon-32.png');
  if (IS_MAC) icon.setTemplateImage(true);
  tray = new Tray(icon);
  tray.setToolTip('IMI-LAN');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开监控', click: showWindow },
    {
      label: '重启引擎',
      click: async () => {
        const ok = await restartEngine();
        if (!ok) dialog.showErrorBox('重启失败', '请检查 go2rtc 配置' + (IS_WIN ? '，或运行「启动监控.bat」。' : '，日志见 ~/Library/Logs/IMI-LAN。'));
      },
    },
    // 安装时没授权、或换过安装目录/网络环境后摄像头超时的手动兜底入口。
    ...(IS_WIN && app.isPackaged ? [{
      label: '修复网络权限（管理员）',
      click: async () => {
        const ok = await elevateFirewallFix();
        logHelper(`firewall: tray repair ${ok ? 'ok' : 'failed'}`);
        if (!ok) {
          dialog.showErrorBox('修复失败', '管理员授权可能被取消，或规则写入失败。请重试，并检查 360、火绒等安全软件是否拦截。');
          return;
        }
        if (prefs.firewallPromptFor) {
          delete prefs.firewallPromptFor;
          savePrefs();
        }
        dialog.showMessageBox({
          type: 'info',
          title: 'IMI-LAN',
          message: '防火墙规则已更新',
          detail: '已允许 IMI-LAN 在当前局域网内接收摄像头数据，专用网络和公用网络都已覆盖。',
          buttons: ['知道了'],
          noLink: true,
        });
      },
    }] : []),
    ...(app.isPackaged ? [{
      label: '开机自启',
      type: 'checkbox',
      checked: app.getLoginItemSettings().openAtLogin,
      click: item => {
        try {
          const settings = { openAtLogin: item.checked };
          // path 只对 Windows 有意义；macOS 上不传
          if (IS_WIN) settings.path = process.execPath;
          app.setLoginItemSettings(settings);
        } catch (e) {
          dialog.showErrorBox('设置失败', e.message);
        }
      },
    }] : []),
    {
      label: '关窗 10 分钟后释放内存',
      type: 'checkbox',
      checked: prefs.releaseWindow !== false,
      click: item => {
        prefs.releaseWindow = item.checked;
        savePrefs();
        if (item.checked) {
          if (win && !win.isVisible()) scheduleRelease();
        } else {
          cancelRelease();
        }
      },
    },
    { label: '打开程序目录', click: () => shell.openPath(ROOT) },
    { type: 'separator' },
    { label: '退出', click: () => { quitting = true; app.quit(); } },
  ]));
  tray.on('click', showWindow);
}

async function runProbe() {
  if (!win) return;
  // 先等到真正的应用页（API_URL），不要采到 loadingPage 的 data: URL
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (win.webContents.getURL().startsWith(API_URL)) break;
    await sleep(250);
  }
  if (win.webContents.isLoading()) {
    await new Promise(resolve => win.webContents.once('did-finish-load', resolve));
  }
  await sleep(25000);
  const cards = await win.webContents.executeJavaScript(`(() => Array.from(document.querySelectorAll('.camera-card')).map(c => {
    const el = c.querySelector('video-stream');
    const v = el && el.video;
    return {
      name: c.dataset.name,
      title: c.querySelector('.card-title b')?.textContent,
      badge: c.querySelector('.state-pill, .live-pill')?.textContent,
      ip: c.querySelector('.card-ip')?.textContent,
      mode: el && el.querySelector('.mode')?.textContent,
      w: v && v.videoWidth,
      h: v && v.videoHeight,
      ready: v && v.readyState,
      err: v && v.error && v.error.code
    };
  }))()`);
  fs.writeFileSync(path.join(LOG_DIR, 'probe.json'), JSON.stringify(cards, null, 2));
  const img = await win.webContents.capturePage();
  fs.writeFileSync(path.join(LOG_DIR, 'probe.png'), img.toPNG());
  quitting = true;
  app.quit();
}

app.on('second-instance', () => {
  showWindow();
});

app.whenReady().then(async () => {
  if (!gotLock) return;
  // 彻底移除默认菜单：autoHideMenuBar 只是平时收起，按 Alt 仍会弹出来
  Menu.setApplicationMenu(null);
  loadPrefs();
  await startControl();
  // 先放窗口（加载页）再等引擎：慢盘 / 端口冲突时不会“点了图标没反应”。
  createWindow();
  createTray();
  // 必须在引擎 bind 之前写好防火墙规则：否则会先弹「专用/公用网络」勾选框。
  // 安装时已提权写过的用户这里只是一次几十毫秒的只读检查。
  await ensureFirewall().catch(() => {});
  const ok = await startEngine();
  if (!ok) {
    app.quit();
    return;
  }
  // 引擎已就绪就先挂页面，别让助手冷启动（最长 15s）拖住首屏；
  // 控制端口没起来时退回旧行为（助手常驻），扫码/房间请求会自然失败后重试。
  loadApp();
  if (PROBE) runProbe();
  if (!ctlPort) await startHelper();
  // 每 10 秒兜底检查一次引擎是否还活着（见 watchEngine 注释）
  setInterval(() => { watchEngine().catch(() => {}); }, 10000);
  app.on('activate', showWindow);
});

// 关闭窗口时隐藏到托盘，由托盘菜单退出
app.on('window-all-closed', () => {});

app.on('before-quit', () => {
  quitting = true;
  saveWindowState();
  stopEngine();
  stopHelper();
});
