import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, '..', 'src', 'components', 'CameraCard.jsx'), 'utf8');

// Extract the automatic-retry effect block (between its comment and the next effect).
const retryEffect = source.slice(
  source.indexOf('First-load timeout + automatic retry'),
  source.indexOf('Reset the local state whenever a new player instance is created'),
);

test('自动重试在帮助弹窗打开时暂停，避免抢走 E-201 修复入口', () => {
  // 弹窗打开时不安排 setTimeout(retry, ...)
  assert.match(retryEffect, /if \(helpOpen\)\s*return/, '缺少 helpOpen 守卫');
  const guardAt = retryEffect.indexOf('if (helpOpen)');
  const timerAt = retryEffect.indexOf('setTimeout(retry');
  assert.ok(guardAt >= 0 && timerAt > guardAt, '守卫必须排在重试定时器之前');

  // helpOpen 必须在依赖数组里，否则弹窗状态变化时 effect 不会重新执行
  const deps = retryEffect.match(/\},\s*\[([^\]]+)\]\);/);
  assert.ok(deps, '未找到 effect 依赖数组');
  assert.match(deps[1], /\bhelpOpen\b/, '依赖数组缺少 helpOpen');
});

test('用户主动重试仍会关闭帮助弹窗（自动重试与手动重试语义不同）', () => {
  const retryFn = source.slice(source.indexOf('const retry = useCallback'), source.indexOf('const handleStatus'));
  assert.match(retryFn, /setHelpInfo\(null\)/);
  assert.match(retryFn, /setHelpOpen\(false\)/);
});

test('修复网络权限按钮在 pending 时显示 spinner 与进度文案', () => {
  const help = readFileSync(join(here, '..', 'src', 'components', 'ErrorHelp.jsx'), 'utf8');
  assert.match(help, /import \{ Button, Spinner \}/, '未导入 Spinner');
  // v3 Button 用 render-prop children 才能自定义 pending 内容
  assert.match(help, /<Button[^>]*isPending=\{fixing\}[^>]*>[\s\S]*?\(\{ isPending \}\)/, '按钮未使用 v3 render-prop');
  assert.match(help, /isPending \? <Spinner/, 'pending 时未显示 Spinner');
  assert.match(help, /正在修复…/, '缺少 pending 文案');
  // 弹窗内独立进度提示
  assert.match(help, /className="help-fixing"/, '缺少弹窗内进度提示');
  assert.match(help, /role="status"/, '进度提示缺少无障碍语义');
});
