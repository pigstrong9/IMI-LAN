const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.resolve(__dirname, '../..');
const read = relative => fs.readFileSync(path.join(root, relative), 'utf8');

test('Electron does not prompt for or repair Windows Firewall', () => {
  const source = read('desktop/main.js');
  assert.doesNotMatch(source, /ensureFirewall|repairFirewall|firewallRuleOk|修复网络权限/);
});

test('no Tauri source tree remains', () => {
  assert.equal(fs.existsSync(path.join(root, 'tauri')), false);
});
