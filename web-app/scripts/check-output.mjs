// Mirrors android/build.py::stage_assets() hard check.
// Run after `npm run build` against the chosen outDir (dist by default).
import { existsSync, readdirSync, statSync } from 'node:fs';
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
// mask a failed build. index.html must be newer than EVERY file under src/
// (previously only src/main.jsx was compared, which a stale dist/ easily passed).
const built = resolve(root, 'index.html');
const source = resolve('src', 'main.jsx');
function newestMtime(dir) {
  let newest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = resolve(dir, entry.name);
    if (entry.isDirectory()) newest = Math.max(newest, newestMtime(p));
    else newest = Math.max(newest, statSync(p).mtimeMs);
  }
  return newest;
}
if (existsSync(built) && existsSync(source)) {
  const newestSrc = newestMtime(resolve('src'));
  const fresh = statSync(built).mtimeMs >= newestSrc;
  console.log(`${fresh ? 'OK  ' : 'FAIL'}  freshness: index.html newer than newest src/** file`);
  if (!fresh) ok = false;
}

if (!ok) {
  console.error('\nOutput contract failed: android stage_assets() would die() or build is stale.');
  process.exit(1);
}
console.log(`\nOutput contract OK (${mode}).`);
