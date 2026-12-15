import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';

// Stage 0 safety: default build goes to ./dist (isolated preview).
// Only `npm run build:release` (--mode release) writes into ../web/,
// which is the shared static dir consumed by go2rtc / Electron / APK / fpk.
export default defineConfig(({ mode }) => {
  const isRelease = mode === 'release';
  // Fixed file names are required by android stage_assets(), but that means
  // browsers cache app.js forever. Stamp the reference in index.html so each
  // release busts the cache without renaming files.
  //
  // 用「源码内容哈希」而不是 Date.now()：时间戳让每次构建产物都不同，
  // CI 的「已提交 web/ 与现场构建一致」门禁就永远失败（也无法复现构建）。
  // 内容不变 → 戳不变；内容一变 → 戳变，缓存照样失效。
  const sourceDigest = () => {
    const hash = createHash('sha256');
    const files = [
      'src/main.jsx',
      'src/App.jsx',
      'src/state/AppContext.jsx',
      'src/state/useAppEngine.js',
      'src/components/Dashboard.jsx',
      'public/video-rtc.js',
      'public/video-stream.js',
      'package.json',
    ];
    for (const rel of files) {
      const p = resolve(__dirname, rel);
      if (existsSync(p)) hash.update(readFileSync(p));
    }
    return hash.digest('hex').slice(0, 12);
  };
  // 允许用环境变量覆盖（发版脚本可传 git sha），否则用内容哈希。
  const stamp = isRelease ? (process.env.IMI_BUILD_STAMP || sourceDigest()) : 'dev';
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
