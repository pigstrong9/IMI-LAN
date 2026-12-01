// Swap the validated release build into ../web without ever leaving it half-written.
// A failed build keeps the previous web/ untouched (four-end packaging stays intact).
import { existsSync, renameSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';

const from = resolve('.release-web');
const to = resolve('..', 'web');
const bak = resolve('..', 'web.prev');
const required = ['index.html', 'app.js', 'style.css'];

for (const name of required) {
  if (!existsSync(resolve(from, name))) {
    console.error(`publish-web: missing .release-web/${name}`);
    process.exit(1);
  }
}

try {
  if (existsSync(bak)) rmSync(bak, { recursive: true, force: true });
  const hadTarget = existsSync(to);
  if (hadTarget) renameSync(to, bak);
  try {
    renameSync(from, to);
  } catch (error) {
    if (hadTarget && !existsSync(to)) renameSync(bak, to);
    throw error;
  }
  if (hadTarget) rmSync(bak, { recursive: true, force: true });
  console.log('publish-web: web/ updated');
} catch (error) {
  console.error('publish-web: swap failed, previous web/ kept:', error.message);
  process.exit(1);
}
