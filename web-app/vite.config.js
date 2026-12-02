import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';

// Stage 0 safety: default build goes to ./dist (isolated preview).
// Only `npm run build:release` (--mode release) writes into ../web/,
// which is the shared static dir consumed by go2rtc / Electron / APK / fpk.
export default defineConfig(({ mode }) => {
  const isRelease = mode === 'release';
  // Fixed file names are required by android stage_assets(), but that means
  // browsers cache app.js forever. Stamp the reference in index.html with a
  // build version so each release busts the cache without renaming files.
  const stamp = isRelease ? String(Date.now()) : 'dev';
  return {
    base: './', // static_dir may be served under any path; keep assets relative
    plugins: [
      react(),
      ...(isRelease ? [{
        name: 'stamp-asset-refs',
        transformIndexHtml(html) {
          return html
            .replace('./app.js', `./app.js?v=${stamp}`)
            .replace('./style.css', `./style.css?v=${stamp}`);
        },
      }] : []),
    ],
    build: {
      // Single entry today — but a future styled async chunk would also map to
      // style.css below and silently overwrite it. Pin the invariant.
      cssCodeSplit: false,
      // Release builds land in a temp dir; scripts/publish-web.mjs validates and
      // swaps it into ../web atomically so a failed build never wipes four-end assets.
      outDir: isRelease ? resolve(__dirname, '.release-web') : resolve(__dirname, 'dist'),
      emptyOutDir: true,
      assetsDir: 'assets',
      rollupOptions: {
        output: {
          // android/build.py::stage_assets() hard-checks these three names.
          // Keep them stable across builds; do NOT hash them.
          entryFileNames: 'app.js',
          chunkFileNames: 'assets/chunk-[name].js',
          assetFileNames: (assetInfo) => {
            if (assetInfo.names?.some((n) => n.endsWith('.css'))) return 'style.css';
            return 'assets/[name][extname]';
          },
        },
      },
    },
    server: { host: '127.0.0.1', port: 5173 },
  };
});
