// 「中国香港」账号区域回归测试：界面选项与各端云服务映射必须一致。
// hk 仅作为界面区域码，底层归属新加坡小米云（sg.api.io.mi.com）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const read = (rel) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
const modals = read('../src/components/Modals.jsx');
const settings = read('../src/components/SettingsDrawer.jsx');
const qrLogin = read('../../qr-login.js');
const qrGo = read('../../fpk/gateway/qr.go');
const hkPatch = read('../../fpk/patches/xiaomi-hk-region.patch');
const buildPy = read('../../fpk/build.py');
const buildSh = read('../../scripts/ci/build-engine.sh');

test('登录弹窗 REGIONS 包含中国香港', () => {
  const decl = modals.match(/const REGIONS = \[([\s\S]*?)\];/);
  assert.ok(decl, '未找到 REGIONS 定义');
  assert.match(decl[1], /\['hk',\s*'中国香港'\]/);
});

test('设置页显示映射包含中国香港', () => {
  assert.match(settings, /hk:\s*'中国香港'/);
});

test('扫码助手与网关都把 hk 映射到新加坡云服务', () => {
  assert.match(qrLogin, /hk:\s*'https:\/\/sg\.api\.io\.mi\.com\/app'/);
  assert.match(qrGo, /"hk":\s*"https:\/\/sg\.api\.io\.mi\.com\/app"/);
});

test('引擎补丁把 hk 归一到 sg（拉流与云端事件）', () => {
  assert.match(hkPatch, /if region == "hk" \{\s*\n\+\s*return "https:\/\/sg\.api\.io\.mi\.com\/app"/);
  assert.match(hkPatch, /if r == "hk" \{\s*\n\+\s*return "sg"/);
  assert.match(buildPy, /"xiaomi-hk-region\.patch"/);
  assert.match(buildSh, /^\s+xiaomi-hk-region\s*$/m);
});
