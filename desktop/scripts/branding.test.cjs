const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.resolve(__dirname, '../..');
const read = relative => fs.readFileSync(path.join(root, relative), 'utf8');

test('desktop shortcuts and uninstall entry use IMI-LAN', () => {
  const pkg = JSON.parse(read('desktop/package.json'));
  assert.equal(pkg.build.nsis.shortcutName, 'IMI-LAN');
  assert.equal(pkg.build.nsis.uninstallDisplayName, 'IMI-LAN');
  assert.match(read('desktop/installer.nsi'), /CreateShortcut "\$DESKTOP\\IMI-LAN\.lnk"/);
});

test('web UI has no Xiaomi branding text', () => {
  for (const file of ['web/index.html', 'web/app.js']) {
    assert.doesNotMatch(read(file), /小米|米家/, file);
  }
});

test('installers ship a config template instead of overwriting user config', () => {
  const pkg = JSON.parse(read('desktop/package.json'));
  const winConfig = pkg.build.win.extraFiles.find(item => item.from === 'vendor/go2rtc.yaml');
  const macConfig = pkg.build.mac.extraResources.find(item => item.from === 'vendor/go2rtc.yaml');
  assert.equal(winConfig?.to, 'go2rtc.yaml.example');
  assert.equal(macConfig?.to, 'go2rtc.yaml.example');
  assert.match(read('desktop/main.js'), /go2rtc\.yaml\.example/);
  assert.equal(pkg.build.nsis.include, 'scripts/installer.nsh');
  assert.match(read('desktop/scripts/installer.nsh'), /CopyFiles[\s\S]*go2rtc\.yaml/);
});

test('config backup is wiped from temp right after the restore', () => {
  const nsh = read('desktop/scripts/installer.nsh');
  const restore = nsh.indexOf('customInstall');
  assert.ok(restore > 0, 'customInstall macro missing');
  assert.match(nsh.slice(restore), /RMDir[^\n]*IMI-LAN-config-backup/);
});

test('runtime source and packaged metadata have no Xiaomi branding text', () => {
  for (const file of [
    'qr-login.js',
    'tauri/src-tauri/src/xiaomi.rs',
    'fpk/gateway/qr.go',
    'fpk/gateway/ptz.go',
    'fpk/patches/xiaomi-login.patch',
    'fpk/patches/xiaomi-control.patch',
    'go2rtc.yaml.example',
    'desktop/go2rtc.win.yaml',
    'desktop/go2rtc.mac.yaml',
    'android/app/src/main/res/values/strings.xml',
    'tauri/src-tauri/tauri.conf.json',
    'fpk/manifest',
    'fpk/app/ui/config',
    'fpk/wizard/uninstall',
  ]) {
    assert.ok(!/小米|米家/.test(read(file)), file);
  }
});
