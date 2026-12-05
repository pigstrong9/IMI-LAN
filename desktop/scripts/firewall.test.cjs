const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.resolve(__dirname, '../..');
const read = relative => fs.readFileSync(path.join(root, relative), 'utf8');

test('desktop writes all-profile LAN firewall rules instead of relying on the prompt', () => {
  const source = read('desktop/main.js');
  // 提权副本只写规则，不建窗口/配置；必须在单实例锁之前处理。
  const fixMode = source.indexOf("process.argv.includes('--fix-firewall')");
  const lock = source.indexOf('app.requestSingleInstanceLock()');
  assert.ok(fixMode > 0, '--fix-firewall entry missing');
  assert.ok(lock > fixMode, '--fix-firewall must run before the single-instance lock');

  // 阻止规则优先级高于允许规则：必须先删干净再添加。按规则名删（清掉换过
  // 安装目录的旧规则）+ 按程序删（清掉系统安全警报生成的规则），缺一不可。
  const deleteByName = source.indexOf("'delete', 'rule', `name=${rule.name}`");
  const deleteByProgram = source.indexOf("'delete', 'rule', 'name=all', `program=${rule.program}`");
  const addAt = source.indexOf("'add', 'rule'");
  assert.ok(deleteByName > 0, 'delete by rule name missing');
  assert.ok(deleteByProgram > deleteByName, 'delete by program must follow delete by name');
  assert.ok(addAt > deleteByProgram, 'rules must be deleted before re-adding');
  assert.match(source, /profile=any/);
  assert.match(source, /remoteip=localsubnet/);
  // 引擎和应用两个程序都要放行：前者收摄像头回包，后者避免 Chromium 弹提示。
  assert.match(source, /IMI-LAN-engine/);
  assert.match(source, /IMI-LAN-app/);
});

test('self-check lets netsh match the program path instead of parsing localized output', () => {
  const source = read('desktop/main.js');
  // 中文安装路径在 GBK/UTF-8 下会乱码，按路径过滤才不会误判规则缺失。
  assert.match(source, /`name=\$\{name\}`, `program=\$\{program\}`/);
  assert.match(source, /'enable=yes',\s*\]/);
  assert.doesNotMatch(source, /out\.toLowerCase\(\)/);
  // 安装器异步提权，启动自检先等它落盘再弹窗。
  assert.match(source, /waitFirewall\(3000\)/);
});

test('firewall check runs before the engine binds a port', () => {
  const source = read('desktop/main.js');
  const ensure = source.indexOf('await ensureFirewall()');
  const start = source.indexOf('const ok = await startEngine()');
  assert.ok(ensure > 0, 'ensureFirewall call missing');
  assert.ok(start > ensure, 'ensureFirewall must run before startEngine');
  // 跳过后不再反复打扰，但托盘保留手动修复入口。
  assert.match(source, /firewallPromptFor === ENGINE/);
  assert.match(source, /修复网络权限（管理员）/);
});

test('E-201 help can trigger the same elevated repair from the page', () => {
  const main = read('desktop/main.js');
  assert.match(main, /ipcMain\.handle\('win:repairFirewall'/);
  const preload = read('desktop/preload.js');
  assert.match(preload, /repairFirewall: \(\) => ipcRenderer\.invoke\('win:repairFirewall'\)/);
  const platform = read('web-app/src/lib/platform.js');
  assert.match(platform, /CAN_FIX_FIREWALL/);
  const help = read('web-app/src/components/ErrorHelp.jsx');
  assert.match(help, /修复网络权限/);
  // 只在 Windows 桌面壳（有提权桥）里出现，网页/安卓不能显示这个按钮。
  assert.match(help, /CAN_FIX_FIREWALL && info\.code === 'E-201'/);
});

test('installer pre-creates the rule and skips it on in-place upgrades', () => {
  const nsh = read('desktop/scripts/installer.nsh');
  assert.match(nsh, /IMI-LAN-engine/);
  assert.match(nsh, /--fix-firewall/);
  assert.match(nsh, /ExecShell "runas"/);
  // 规则检查与自检同源：让 netsh 按程序路径匹配，避免解析中文输出。
  assert.match(nsh, /program="\$INSTDIR\\go2rtc\.exe"/);
  assert.doesNotMatch(nsh, /StrContains/);
});

test('no Tauri source tree remains', () => {
  assert.equal(fs.existsSync(path.join(root, 'tauri')), false);
});
