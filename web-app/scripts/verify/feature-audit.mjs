// Static parity audit: legacy monolithic web vs the React rewrite.
// Extracts the legacy surface from git HEAD and checks which pieces the new
// source still references. Run: npm run verify:audit
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

const appRoot = resolve(import.meta.dirname, '..', '..');
const repoRoot = resolve(appRoot, '..');
const outDir = resolve(appRoot, '.verify');
mkdirSync(outDir, { recursive: true });

function readLegacy(relPath) {
  for (const ref of ['main', 'HEAD~1', 'HEAD']) {
    try {
      const content = execFileSync('git', ['show', `${ref}:${relPath}`], { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      if (relPath === 'web/app.js' && content.split('\n').length < 100) continue;
      return { ref, content };
    } catch { /* try next ref */ }
  }
  return { ref: 'HEAD', content: execFileSync('git', ['show', `HEAD:${relPath}`], { cwd: repoRoot, encoding: 'utf8' }) };
}

const { ref: legacyRef, content: legacy } = readLegacy('web/app.js');

function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const p = resolve(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}
const srcFiles = walk(resolve(appRoot, 'src')).filter((p) => /\.(jsx?|css)$/.test(p));
const src = srcFiles.map((p) => readFileSync(p, 'utf8')).join('\n');
const srcWithoutTests = srcFiles
  .filter((p) => !/Test\.jsx$/.test(p))
  .map((p) => readFileSync(p, 'utf8'))
  .join('\n');
const layoutSrc = readFileSync(resolve(appRoot, 'src/lib/layout.js'), 'utf8');
const dashboardSrc = readFileSync(resolve(appRoot, 'src/components/Dashboard.jsx'), 'utf8');
const componentsSrc = srcFiles
  .filter((p) => p.replaceAll('\\', '/').includes('/components/') && !/Test\.jsx$/.test(p))
  .map((p) => readFileSync(p, 'utf8'))
  .join('\n');

const has = (text, re) => re.test(text);
const usedOutside = (name, dirs = ['components', 'state']) => srcFiles
  .filter((p) => !/Test\.jsx$/.test(p) && dirs.some((d) => p.replaceAll('\\', '/').includes(d)))
  .filter((p) => readFileSync(p, 'utf8').includes(name));

const checks = [];
const check = (group, name, legacyHint, ok, note = '') => checks.push({ group, name, legacyHint, ok, note });

// ---- networking / engine ----
check('接口', '引擎状态 /api', 'checkEngine()', has(srcWithoutTests, /fetch\('\/api'/), 'useAppEngine');
check('接口', '流列表 GET /api/streams', 'refreshStreams()', has(srcWithoutTests, /\/api\/streams/));
check('接口', '流更新 PUT /api/streams', 'applyQuality()', has(srcWithoutTests, /method:\s*'PUT'/));
check('接口', '流删除 DELETE /api/streams?src=', 'deleteCamera()/clearCameras()', has(srcWithoutTests, /method:\s*'DELETE'/));
check('接口', '配置解析 /api/config', 'parseStreamUrls()', has(srcWithoutTests, /\/api\/config/));
check('接口', 'PTZ 指令 /ptz', 'ptzMove()', has(srcWithoutTests, /fetch\('\/ptz\?/));
check('接口', 'PTZ 能力 /ptz/spec', 'ptzProbe()', has(srcWithoutTests, /\/ptz\/spec/));
check('接口', '密码登录 POST /api/xiaomi', 'postLogin()', has(srcWithoutTests, /fetch\('\/api\/xiaomi'/));
check('接口', '网关健康 /__imi/health', 'detectGatewayMode()', usedOutside('detectGatewayMode', ['state', 'components', 'App.jsx']).length > 0, 'api.js 有定义，但只有测试页用');
check('接口', '网关登出 /__imi/logout', 'btnGatewayLogout', has(srcWithoutTests, /__imi\/logout/));
check('接口', '二维码助手 /qr/*', 'qrApi()', has(srcWithoutTests, /\/qr\/(new|status|image|cancel)/));
check('接口', '房间数据 /rooms', 'syncRooms()', has(srcWithoutTests, /QR_ORIGIN[\s\S]*\/rooms/));
check('接口', '强制刷新房间 force=1', 'syncRooms(force)', has(srcWithoutTests, /force/));

// ---- persistence ----
for (const key of ['imi.settings', 'imi.meta', 'imi.paused', 'imi.rooms', 'imi.user', 'imi.region', 'imi.memV1']) {
  const legacyUses = legacy.includes(`'${key}'`);
  const newUses = src.includes(`'${key}'`);
  if (legacyUses) check('持久化', key, key, newUses, newUses ? '' : '新代码未引用');
}
check('持久化', 'imi.paused 有读写 UI（暂停摄像头）', 'paused set + pause/resume', has(componentsSrc, /type:\s*'paused'|paused\.(has|add|delete)/), '状态存在但界面没有暂停入口');
check('持久化', '登录后写入 imi.user', 'saveUser()', has(srcWithoutTests, /localStorage\.setItem\('imi\.user'/), '登录成功后没有持久化账号');
check('持久化', '房间布局记忆 roomLayouts', 'rememberLayout()', has(srcWithoutTests, /roomLayouts/), '已从默认设置移除');

// ---- login / account ----
check('登录', '扫码登录', 'startQrLogin()', has(srcWithoutTests, /\/qr\/new/));
check('登录', '密码登录', 'formLogin', has(srcWithoutTests, /doPassword/));
check('登录', '图形验证码挑战', 'handleChallenge()/captchaImg', has(srcWithoutTests, /captcha/));
check('登录', '短信/邮箱验证码挑战', 'verify_phone/verify_email', has(srcWithoutTests, /verify_phone/));
check('登录', '登录区域选择 (cn/global)', 'loginRegion/setRegion', has(srcWithoutTests, /setRegion|loginRegion|<select/), '只有读取，没有切换入口');
check('登录', '登录后选择设备（设备列表/搜索/全选）', 'deviceList/pickSearch/btnAddSelected', has(srcWithoutTests, /device-list|pick-search|addSelected/));
check('登录', '账号切换 / 重新登录', 'accountBtn/btnRelogin', has(srcWithoutTests, /accountBtn|btnRelogin|重新登录/));

// ---- dashboard / cards ----
check('首页', '多窗口布局切换', 'selectLayout()', has(srcWithoutTests, /setLayout|layoutSpec/));
check('首页', '全部摄像头布局 (all)', "LAYOUTS.all", has(layoutSrc, /(?:'all'|all)\s*:\s*\{/), 'LAYOUT_SPEC 没有 all');
check('首页', '房间分组与过滤', 'renderRooms()/selectRoom()', has(srcWithoutTests, /roomLabel|pickVisibleCameras/));
check('首页', '单画面房间子列表', 'room-sub', has(srcWithoutTests, /room-sub|single.*group/), '1x1 下不能直接选房间内某一台');
check('首页', '门铃/电池设备过滤', 'isBatteryModel()', has(srcWithoutTests, /isBatteryModel/));
check('首页', '排序（拖动/上下移）', 'renderSortList()', has(srcWithoutTests, /SortModal/));
check('首页', '删除单台摄像头', 'deleteCamera()', has(srcWithoutTests, /deleteCamera|删除摄像头/));
check('首页', '单台暂停/续播', 'suspend()/resume()', has(srcWithoutTests, /suspend|resume|暂停/));
check('首页', '单卡画质轮换 / 全屏画质按钮', 'cycleQuality()/btnViewerQuality', has(srcWithoutTests, /onQuality|quality-chip/));
check('首页', '摄像头 IP / MAC 展示', 'parseInfo()', has(dashboardSrc, /\bip:\s*[A-Za-z{]/), 'CameraCard 读 camera.ip，但 Dashboard 从未赋值');
check('首页', '墙模式', 'enterWall()/exitWall()', has(srcWithoutTests, /useWallMode/));

// ---- viewer / player ----
check('播放器', '播放器桥接与重连', 'makePlayer()/scheduleRetry()', has(srcWithoutTests, /VideoStreamElement/));
check('播放器', '静音（全局/单卡）', 'applyMute()', has(srcWithoutTests, /type: 'muted'/));
check('播放器', '截图保存', 'snapshot()', has(srcWithoutTests, /snapshot\(/));
check('播放器', '录像', 'toggleRecord()', has(srcWithoutTests, /MediaRecorder/));
check('播放器', '画中画', 'btnViewerPip', has(srcWithoutTests, /requestPictureInPicture/));
check('播放器', '缩放/双击复位', 'createZoom()', has(srcWithoutTests, /useZoom/));
check('播放器', '查看器左右切换/数字直达', 'stepViewer()', has(srcWithoutTests, /ArrowLeft|ArrowRight/));
check('播放器', '查看器「连接较慢」提示', 'viewerSlow', has(srcWithoutTests, /连接较慢|slowHint/), '新卡片有超时，但查看器没有慢提示');
check('播放器', 'PTZ 方向盘/反转/步长', 'ptzMountPad()', has(srcWithoutTests, /PtzPad|ptzFlip/));

// ---- settings / misc ----
check('设置', '主题（自动/亮/暗）', 'cycleTheme()', has(srcWithoutTests, /cycleTheme|THEME_ORDER/));
check('设置', '后台休眠 / 保持连接 / 屏幕常亮', 'setBgSleep/setKeepAlive/setKeepScreen', has(srcWithoutTests, /bgSleep|keepAlive|keepScreen/));
check('设置', '检查更新', 'updateRow/updateStatus', has(srcWithoutTests, /checkUpdate/));
check('设置', '更新下载/跳转', 'update link', has(srcWithoutTests, /updateInfo\.url|查看更新/));
check('设置', '窗口比例 fill/fit + 16:9/4:3', 'boxAspect()/fitGrid()', has(srcWithoutTests, /--card-ar|data-fit|display.*'fit'/));
check('设置', '复制文本', 'copyText()', usedOutside('copyText', ['components']).length > 0, 'utils 有实现但界面未使用');
check('设置', '触觉反馈', 'haptic()', has(srcWithoutTests, /navigator\.vibrate|haptic/), '安卓震动反馈未移植');

const failures = checks.filter((c) => !c.ok);
const byGroup = [...new Set(checks.map((c) => c.group))];

let md = `# 新旧功能对照（自动审计）\n\n`;
md += `- 旧版来源：\`git show ${legacyRef}:web/app.js\`（${legacy.split('\n').length} 行）\n`;
md += `- 新版来源：\`web-app/src\`（${srcFiles.length} 个文件）\n`;
md += `- 结果：${checks.length} 项，通过 ${checks.length - failures.length}，缺口/待确认 ${failures.length}\n\n`;
for (const group of byGroup) {
  md += `## ${group}\n\n| 状态 | 功能 | 旧版线索 | 说明 |\n|---|---|---|---|\n`;
  for (const c of checks.filter((x) => x.group === group)) {
    md += `| ${c.ok ? '✅' : '❌'} | ${c.name} | \`${c.legacyHint}\` | ${c.note || ''} |\n`;
  }
  md += '\n';
}
md += `## 旧版 API 面\n\n`;
const legacyApis = [...legacy.matchAll(/(?:api\(|fetch\()\s*['"\`](\/[^'"\`?]*)/g)].map((m) => m[1]);
md += [...new Set(legacyApis)].sort().map((a) => `- \`${a}\``).join('\n') + '\n\n';
md += `## 旧版 localStorage\n\n`;
const keys = [...new Set([...legacy.matchAll(/'imi\.[a-zA-Z0-9_.]+'/g)].map((m) => m[0].slice(1, -1)))].sort();
md += keys.map((k) => `- \`${k}\``).join('\n') + '\n';

writeFileSync(resolve(outDir, 'feature-audit.md'), md);
console.log(`feature audit: ${checks.length - failures.length}/${checks.length} present -> .verify/feature-audit.md`);
for (const f of failures) console.log(`MISSING  [${f.group}] ${f.name}${f.note ? ' — ' + f.note : ''}`);
if (failures.length) process.exitCode = 1;
