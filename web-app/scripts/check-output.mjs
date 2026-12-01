// Mirrors android/build.py::stage_assets() hard check.
// Run after `npm run build` against the chosen outDir (dist by default).
import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

const mode = process.argv[2] || 'preview';
const root = mode === 'release' ? resolve('..', 'web') : resolve('dist');
const required = ['index.html', 'app.js', 'style.css'];

let ok = true;
for (const name of required) {
  const p = resolve(root, name);
  const exists = existsSync(p);
  console.log(`${exists ? 'OK  ' : 'FAIL'}  ${p}`);
  if (!exists) ok = false;
}

// Freshness guard: a stale dist/ from a previous successful build must not
// mask a failed build. index.html must be newer than the entry source.
const built = resolve(root, 'index.html');
const source = resolve('src', 'main.jsx');
if (existsSync(built) && existsSync(source)) {
  const fresh = statSync(built).mtimeMs >= statSync(source).mtimeMs;
  console.log(`${fresh ? 'OK  ' : 'FAIL'}  freshness: index.html >= src/main.jsx`);
  if (!fresh) ok = false;
}

if (!ok) {
  console.error('\nOutput contract failed: android stage_assets() would die() or build is stale.');
  process.exit(1);
}
console.log(`\nOutput contract OK (${mode}).`);
