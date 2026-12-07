const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.resolve(__dirname, '../..');
const read = relative => fs.readFileSync(path.join(root, relative), 'utf8');
const {
  LEGACY_RULE_NAMES,
  RULE_NAMES,
  buildCheckScript,
  buildFixScript,
  createFirewall,
  parseCheckOutput,
  psQuote,
} = require('../firewall');

const rules = [
  { name: RULE_NAMES.engine, program: 'C:\\Program Files\\IMI-LAN\\go2rtc.exe' },
  { name: RULE_NAMES.app, program: 'C:\\Program Files\\IMI-LAN\\IMI-LAN.exe' },
];

test('check uses structured PowerShell objects instead of invalid netsh show filters', () => {
  const script = buildCheckScript(rules);
  // netsh advfirewall firewall show rule 只支持 name/profile/type/verbose；
  // program/action/enable 是 add/delete 的参数，之前传进去会直接报错。
  assert.match(script, /Get-NetFirewallRule/);
  assert.match(script, /Get-NetFirewallApplicationFilter/);
  assert.match(script, /Get-NetFirewallAddressFilter/);
  assert.doesNotMatch(script, /netsh/i);
  assert.doesNotMatch(script, /\bprogram=/i);
  assert.match(script, /IMI-LAN-engine/);
  assert.match(script, /IMI-LAN-app/);
  assert.match(script, /profile/i);
  assert.match(script, /LocalSubnet/);
});

test('fix removes rules by name and program, then writes LAN-only rules', () => {
  const script = buildFixScript(rules);
  assert.match(script, /Remove-NetFirewallRule/);
  assert.match(script, /New-NetFirewallRule/);
  assert.match(script, /-Direction Inbound/);
  assert.match(script, /-Action Allow/);
  assert.match(script, /-Profile Any/);
  assert.match(script, /-RemoteAddress LocalSubnet/);
  assert.match(script, /go2rtc\.exe/);
  assert.match(script, /IMI-LAN\.exe/);
  for (const legacy of LEGACY_RULE_NAMES) {
    assert.ok(script.includes(legacy), `legacy rule ${legacy} must be cleaned up`);
  }
  assert.doesNotMatch(script, /netsh/i);
});

test('PowerShell paths are single-quoted and apostrophes are escaped', () => {
  assert.equal(psQuote("C:\\it's\\go2rtc.exe"), "'C:\\it''s\\go2rtc.exe'");
  const script = buildCheckScript([
    { name: RULE_NAMES.engine, program: "C:\\it's\\go2rtc.exe" },
    rules[1],
  ]);
  assert.match(script, /C:\\it''s\\go2rtc\.exe/);
});

test('check output is parsed from the last marker line', () => {
  assert.deepEqual(
    parseCheckOutput('warning\r\nIMI_FW:{"ready":true,"issues":[]}\r\n'),
    { ready: true, issues: [] },
  );
  assert.deepEqual(
    parseCheckOutput('IMI_FW:{"ready":false,"issues":["missing:IMI-LAN-engine"]}'),
    { ready: false, issues: ['missing:IMI-LAN-engine'] },
  );
  assert.equal(parseCheckOutput('').ready, false);
  assert.equal(parseCheckOutput('IMI_FW:not-json').ready, false);
});

test('ready reports false when PowerShell cannot run', () => {
  const fw = createFirewall({
    rules,
    platform: 'win32',
    run: () => { throw new Error('powershell missing'); },
  });
  assert.equal(fw.ready(), false);
  assert.equal(fw.check().ready, false);
});

test('fix rewrites rules and only succeeds when the post-fix check passes', () => {
  const calls = [];
  const outputs = [
    '', // fix script output is ignored
    'IMI_FW:{"ready":true,"issues":[]}', // post-fix check
  ];
  const fw = createFirewall({
    rules,
    platform: 'win32',
    run: (script, timeout) => {
      calls.push({ script, timeout });
      return outputs.shift();
    },
  });
  assert.equal(fw.fix(), true);
  assert.equal(calls.length, 2);
  assert.match(calls[0].script, /New-NetFirewallRule/);
  assert.match(calls[1].script, /Get-NetFirewallRule/);
});

test('fix reports failure when a block rule survives', () => {
  const fw = createFirewall({
    rules,
    platform: 'win32',
    run: () => 'IMI_FW:{"ready":false,"issues":["blocked"]}',
  });
  assert.equal(fw.fix(), false);
});

test('startup check runs before the engine binds a port', () => {
  const source = read('desktop/main.js');
  const ensure = source.indexOf('await ensureFirewall()');
  const start = source.indexOf('const ok = await startEngine()');
  assert.ok(ensure > 0, 'ensureFirewall call missing');
  assert.ok(start > ensure, 'ensureFirewall must run before startEngine');
  // 跳过后不再反复打扰，但托盘保留手动修复入口。
  assert.match(source, /firewallPromptFor === ENGINE/);
  assert.match(source, /修复网络权限（管理员）/);

  // --check-firewall 和 --fix-firewall 都必须在单实例锁之前处理。
  const checkMode = source.indexOf("process.argv.includes('--check-firewall')");
  const fixMode = source.indexOf("process.argv.includes('--fix-firewall')");
  const lock = source.indexOf('app.requestSingleInstanceLock()');
  assert.ok(checkMode > 0, '--check-firewall entry missing');
  assert.ok(fixMode > checkMode, '--fix-firewall entry missing');
  assert.ok(lock > fixMode, 'firewall modes must run before the single-instance lock');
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

test('installer delegates the check to the app and never uses invalid show filters', () => {
  const nsh = read('desktop/scripts/installer.nsh');
  assert.match(nsh, /--check-firewall/);
  assert.match(nsh, /--fix-firewall/);
  assert.match(nsh, /ExecShell "runas"/);
  assert.doesNotMatch(nsh, /nsExec::ExecToStack[^\n]*netsh/i);
  assert.doesNotMatch(nsh, /\bprogram="\$INSTDIR/i);

  const nsi = read('desktop/installer.nsi');
  assert.match(nsi, /--check-firewall/);
  assert.match(nsi, /--fix-firewall/);
  assert.doesNotMatch(nsi, /nsExec::ExecToStack[^\n]*netsh/i);
});

test('packaged app includes firewall.js', () => {
  const pkg = JSON.parse(read('desktop/package.json'));
  assert.ok(pkg.build.files.includes('firewall.js'));
});

test('manual fallback bat uses the same rule names as the app', () => {
  const source = read('web-app/public/fix-firewall.bat');
  const built = read('web/fix-firewall.bat');
  assert.match(source, /IMI-LAN-engine/);
  assert.match(source, /IMI-LAN-app/);
  assert.doesNotMatch(source, /New-NetFirewallRule -DisplayName 'IMI LAN go2rtc camera'/);
  assert.equal(built, source, 'run npm run build:release in web-app to refresh web/fix-firewall.bat');
});

test('no Tauri source tree remains', () => {
  assert.equal(fs.existsSync(path.join(root, 'tauri')), false);
});
