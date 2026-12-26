// Deterministic go2rtc + QR-helper mock for verify/run.mjs.
// Serves the release web/ and records every API request for assertions.
import http from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { resolve, extname } from 'node:path';

const WEB_PORT = Number(process.env.VERIFY_WEB_PORT || 18193);
const HELPER_PORT = Number(process.env.VERIFY_HELPER_PORT || 19841);
const ROOT = resolve(import.meta.dirname, '../../..');
const WEB = resolve(ROOT, 'web');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

const MODELS = {
  cam_1001: 'chuangmi.camera.029a02',
  cam_1002: 'chuangmi.camera.061a01',
  cam_2001: 'chuangmi.cateye.1',
  cam_3001: 'isa.camera.hlmax',
};
const ROOMS = {
  ok: true,
  devices: [
    { did: '1001', name: '客厅摄像头', room: '客厅', model: MODELS.cam_1001, online: true },
    { did: '1002', name: '主卧摄像头', room: '主卧', model: MODELS.cam_1002, online: true },
  ],
};

const ROOMS_ORIGINAL_NAMES = ROOMS.devices.map((d) => d.name);

function initialStreams() {
  return {
    cam_1001: { producers: [{ url: `xiaomi://u:cn@192.0.2.10?did=1001&model=${MODELS.cam_1001}&subtype=2`, protocol: 'xiaomi', bytes_recv: 0 }] },
    cam_1002: { producers: [{ url: `xiaomi://u:cn@192.0.2.11?did=1002&model=${MODELS.cam_1002}&subtype=2`, protocol: 'xiaomi', bytes_recv: 0 }] },
    cam_2001: { producers: [{ url: `xiaomi://u:cn@192.0.2.12?did=2001&model=${MODELS.cam_2001}&subtype=1`, protocol: 'xiaomi', bytes_recv: 0 }] },
  };
}

function initialRecordingSettings() {
  return {
    enabled: false, dir: '', segment_secs: 300, retention_days: 7, max_bytes: 0,
    cameras: { cam_1001: { enabled: true }, cam_1002: { enabled: false } },
  };
}

function initialRecordingFiles() {
  return {
    cam_1001: [
      { name: '20261220-230500.mp4', start: 1797779100, size: 8000000 },
      { name: '20261220-230000.mp4', start: 1797778800, size: 9000000, duration: 300 },
      { name: '20261219-100000.mp4', start: 1797645600, size: 7000000 },
    ],
    cam_1002: [],
  };
}

const state = {
  streams: initialStreams(),
  rooms: true,
  roomMode: 'default',
  gateway: false,
  recording: false,
  recordingAudio: false, // new gateway: audio_supported + partial camera updates
  recordingSettings: initialRecordingSettings(),
  recordingFiles: initialRecordingFiles(),
  dual: false, // append the dual-lens fixture to /api/xiaomi sources
  user: true, // false: GET /api/xiaomi without id returns [] (reaches the login step)
  xiaomiFails: 0, // next N id-based /api/xiaomi GETs answer 500 (engine restart window)
  log: [],
};
let logSeq = 0;

function reset() {
  state.streams = initialStreams();
  state.rooms = true;
  state.roomMode = 'default';
  state.gateway = false;
  state.recording = false;
  state.recordingAudio = false;
  state.recordingSettings = initialRecordingSettings();
  state.recordingNoDir = false;
  state.recordingFiles = initialRecordingFiles();
  state.dual = false;
  state.user = true;
  state.xiaomiFails = 0;
  state.log = [];
  logSeq = 0;
  dualModel = 'hlmax';
  // Undo any /__mock/rename so scenario order never matters.
  SOURCES.forEach((s, i) => { s.name = SOURCES_ORIGINAL_NAMES[i]; });
  ROOMS.devices.forEach((d, i) => { d.name = ROOMS_ORIGINAL_NAMES[i]; });
}

function roomsPayload() {
  if (state.roomMode === 'pair') {
    return {
      ok: true,
      devices: [
        { did: '1001', name: '客厅摄像头', room: '客厅', model: MODELS.cam_1001, online: true },
        { did: '1002', name: '主卧摄像头', room: '客厅', model: MODELS.cam_1002, online: true },
      ],
    };
  }
  return ROOMS;
}

const SOURCES = [
  { name: '客厅摄像头', info: 'ip: 192.0.2.10, mac: AA:BB:CC:DD:EE:01', url: 'xiaomi://verify-user:cn@192.0.2.10?did=1001&model=chuangmi.camera.029a02' },
  { name: '主卧摄像头', info: 'ip: 192.0.2.11, mac: AA:BB:CC:DD:EE:02', url: 'xiaomi://verify-user:cn@192.0.2.11?did=1002&model=chuangmi.camera.061a01' },
  { name: '门铃', info: 'ip: 192.0.2.12, mac: AA:BB:CC:DD:EE:03', url: 'xiaomi://verify-user:cn@192.0.2.12?did=2001&model=chuangmi.cateye.1' },
];
// /__mock/rename mutates SOURCES to simulate a Mi Home rename; snapshot the
// original names so reset() restores them (otherwise later scenarios see the
// renamed device and their add-flow counts drift).
const SOURCES_ORIGINAL_NAMES = SOURCES.map((s) => s.name);

// Opt-in dual-lens device for the P2-1 scenario. Kept out of the default list
// so the existing add/delete counts stay deterministic.
const DUAL_SOURCE = {
  name: '门口双摄',
  info: 'ip: 192.0.2.30, mac: AA:BB:CC:DD:EE:30',
  url: 'xiaomi://verify-user:cn@192.0.2.30?did=3001&model=isa.camera.hlmax',
};

// Models whose fixed lens has a different subtype table (issue #2). The verify
// run swaps the dual fixture's model so the fixed-lens mapping is covered.
const DUAL_MODELS = {
  hlmax: 'isa.camera.hlmax',
  c500ch: 'mxiang.camera.c500ch',
};
let dualModel = 'hlmax';

function dualSource() {
  const model = DUAL_MODELS[dualModel] || DUAL_MODELS.hlmax;
  return { ...DUAL_SOURCE, url: DUAL_SOURCE.url.replace(/model=[^&]*/, `model=${model}`) };
}

function logRequest(source, req, url) {
  state.log.push({ seq: ++logSeq, t: Date.now(), source, method: req.method, path: url.pathname, query: url.search });
}

function send(res, code, type, body, extra = {}) {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', ...extra });
  res.end(body);
}

function configText() {
  let out = 'streams:\n';
  for (const [name, info] of Object.entries(state.streams)) {
    out += `  ${name}:\n    - ${info.producers[0].url}\n`;
  }
  return out;
}

function startWeb() {
  return new Promise((resolveListen) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const p = url.pathname;
      if (p.startsWith('/__mock/')) {
        if (p === '/__mock/reset') { reset(); return send(res, 200, 'application/json', '{"ok":true}'); }
        if (p === '/__mock/rooms') {
          state.rooms = url.searchParams.get('enabled') !== '0';
          if (url.searchParams.get('mode')) state.roomMode = url.searchParams.get('mode');
          return send(res, 200, 'application/json', JSON.stringify({ enabled: state.rooms, mode: state.roomMode }));
        }
        // Simulate a Mi Home rename: /api/xiaomi sources AND the rooms helper
        // both report the new name (otherwise syncNicknames would restore the
        // old one and mask what we are testing).
        if (p === '/__mock/rename') {
          const from = url.searchParams.get('from') || '';
          const to = url.searchParams.get('to') || '';
          let hit = 0;
          for (const s of SOURCES) {
            if (from && s.name === from) { s.name = to; hit += 1; }
          }
          for (const d of ROOMS.devices) {
            if (from && d.name === from) d.name = to;
          }
          return send(res, 200, 'application/json', JSON.stringify({ renamed: hit, to }));
        }
        if (p === '/__mock/gateway') { state.gateway = url.searchParams.get('enabled') !== '0'; return send(res, 200, 'application/json', JSON.stringify({ gateway: state.gateway })); }
        if (p === '/__mock/recording') {
          if (url.searchParams.has('enabled')) {
            state.recording = url.searchParams.get('enabled') !== '0';
            state.recordingSettings.enabled = state.recording;
          }
          if (url.searchParams.has('nodir')) state.recordingNoDir = url.searchParams.get('nodir') !== '0';
          if (url.searchParams.has('audio')) {
            state.recordingAudio = url.searchParams.get('audio') === '1';
            if (state.recordingAudio && state.recordingSettings.cameras?.cam_1002) {
              state.recordingSettings.cameras.cam_1002.audio = true;
            }
          }
          return send(res, 200, 'application/json', JSON.stringify({ recording: state.recording, noDir: !!state.recordingNoDir, audio: state.recordingAudio }));
        }
        if (p === '/__mock/user') { state.user = url.searchParams.get('enabled') !== '0'; return send(res, 200, 'application/json', JSON.stringify({ enabled: state.user })); }
        if (p === '/__mock/dual') {
          state.dual = url.searchParams.get('enabled') !== '0';
          const model = url.searchParams.get('model');
          if (model && DUAL_MODELS[model]) dualModel = model;
          return send(res, 200, 'application/json', JSON.stringify({ dual: state.dual, model: dualModel }));
        }
        if (p === '/__mock/streams/clear') { state.streams = {}; return send(res, 200, 'application/json', '{"ok":true}'); }
        if (p === '/__mock/xiaomi-fail') { state.xiaomiFails = Number(url.searchParams.get('n') || 0); return send(res, 200, 'application/json', '{"ok":true}'); }
        if (p === '/__mock/log') return send(res, 200, 'application/json', JSON.stringify(state.log));
        if (p === '/__mock/clear') { state.log = []; return send(res, 200, 'application/json', '{"ok":true}'); }
        return send(res, 404, 'application/json', '{"ok":false}');
      }
      if (p.startsWith('/recording/')) {
        if (p === '/recording/status' && req.method === 'GET') {
          logRequest('engine', req, url);
          const st = state.recordingSettings;
          const cams = ['cam_1001', 'cam_1002'].map((name) => {
            const enabled = !!st.cameras?.[name]?.enabled;
            const on = state.recording && enabled;
            return {
              name, enabled, state: on ? 'recording' : (enabled ? 'idle' : 'disabled'),
              since: '2026-12-20T23:00:00+08:00', last_error: '', restarts: 0,
              active_file: on ? '20261220-231500.mp4' : '',
              ...(state.recordingAudio ? {
                audio_state: st.cameras?.[name]?.audio ? (state.recording ? 'pending' : 'idle') : 'off',
                audio_warning: '',
              } : {}),
            };
          });
          return send(res, 200, 'application/json', JSON.stringify({
            audio_supported: state.recordingAudio,
            available: true, ffmpeg_version: 'ffmpeg version verify', ffmpeg_error: '',
            enabled: state.recording,
            dir: state.recordingNoDir ? '' : '/vol1/1000/IMI-LAN',
            dir_label: state.recordingNoDir ? '' : '已授权目录',
            dirs: state.recordingNoDir ? [] : [{ path: '/vol1/1000/IMI-LAN', label: '已授权目录' }],
            dir_writable: !state.recordingNoDir,
            dir_error: state.recordingNoDir ? '没有已授权的共享文件夹，请在飞牛应用中心为 IMI-LAN 授权共享文件夹后重启应用' : '',
            free_bytes: 50 * 1024 ** 3, total_bytes: 100 * 1024 ** 3,
            usage_bytes: 12 * 1024 ** 2, disk_low: false,
            cameras: cams, allow_any_dir: false,
          }));
        }
        if (p === '/recording/settings' && req.method === 'GET') {
          logRequest('engine', req, url);
          return send(res, 200, 'application/json', JSON.stringify({
            ...state.recordingSettings,
            enabled: state.recording,
            candidates: state.recordingNoDir ? [] : [{ path: '/vol1/1000/IMI-LAN', label: '已授权目录' }],
            effective_dir: state.recordingNoDir ? '' : '/vol1/1000/IMI-LAN',
            dir_label: state.recordingNoDir ? '' : '已授权目录', allow_any_dir: false,
          }));
        }
        if (p === '/recording/settings' && req.method === 'PUT') {
          let body = '';
          req.on('data', (c) => { body += c; });
          req.on('end', () => {
            let patch = {};
            try { patch = JSON.parse(body || '{}'); } catch { patch = {}; }
            if (typeof patch.enabled === 'boolean') {
              state.recording = patch.enabled;
              state.recordingSettings.enabled = patch.enabled;
            }
            for (const k of ['dir', 'segment_secs', 'retention_days', 'max_bytes']) {
              if (patch[k] !== undefined) state.recordingSettings[k] = patch[k];
            }
            if (patch.cameras && typeof patch.cameras === 'object') {
              for (const [name, v] of Object.entries(patch.cameras)) {
                const prev = state.recordingSettings.cameras?.[name] || {};
                const obj = typeof v === 'object' && v ? v : null;
                const enabled = typeof v === 'boolean'
                  ? v
                  : state.recordingAudio
                    ? (obj && 'enabled' in obj ? !!obj.enabled : !!prev.enabled)
                    : !!obj?.enabled;
                const label = obj?.label ? obj.label : prev.label;
                const audio = state.recordingAudio && obj && 'audio' in obj ? !!obj.audio : prev.audio;
                state.recordingSettings.cameras = {
                  ...state.recordingSettings.cameras,
                  [name]: { ...prev, enabled, ...(audio !== undefined ? { audio } : {}), ...(label ? { label } : {}) },
                };
              }
            }
            state.log.push({ seq: ++logSeq, t: Date.now(), source: 'engine', method: 'PUT', path: p, query: url.search, body });
            send(res, 200, 'application/json', '{"ok":true}');
          });
          return;
        }
        if (p === '/recording/files' && req.method === 'GET') {
          logRequest('engine', req, url);
          const cam = url.searchParams.get('camera') || '';
          const files = (state.recordingFiles[cam] || []).slice();
          return send(res, 200, 'application/json', JSON.stringify({ camera: cam, files }));
        }
        if (p === '/recording/play' && req.method === 'GET') {
          logRequest('engine', req, url);
          return send(res, 200, 'video/mp4', Buffer.alloc(0));
        }
        if (p === '/recording/file') {
          if (req.method === 'DELETE') {
            const cam = url.searchParams.get('camera') || '';
            const name = url.searchParams.get('name') || '';
            state.log.push({ seq: ++logSeq, t: Date.now(), source: 'engine', method: 'DELETE', path: p, query: url.search, body: '' });
            state.recordingFiles[cam] = (state.recordingFiles[cam] || []).filter((f) => f.name !== name);
            res.writeHead(204, { 'Cache-Control': 'no-store' });
            res.end();
            return;
          }
          logRequest('engine', req, url);
          return send(res, 200, 'video/mp4', Buffer.alloc(0));
        }
        return send(res, 404, 'application/json', '{"error":"not found"}');
      }
      if (p === '/api') return send(res, 200, 'application/json', JSON.stringify({ version: '1.10.0-verify' }));
      if (p === '/api/config') return send(res, 200, 'text/yaml; charset=utf-8', configText());
      if (p === '/__imi/password') {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          state.log.push({ seq: ++logSeq, t: Date.now(), source: 'engine', method: req.method, path: p, query: '', body });
          send(res, 200, 'application/json', '{"ok":true}');
        });
        return;
      }
      if (p === '/api/streams') {
        logRequest('engine', req, url);
        if (req.method === 'DELETE') {
          const name = url.searchParams.get('src') || '';
          delete state.streams[name];
          return send(res, 200, 'application/json', '{"ok":true}');
        }
        if (req.method === 'PUT') {
          const name = url.searchParams.get('name') || '';
          const srcs = url.searchParams.getAll('src').filter(Boolean);
          if (name && srcs.length) {
            const producers = srcs.map((src) => ({
              url: src,
              protocol: src.startsWith('ffmpeg:') ? 'ffmpeg' : 'xiaomi',
              bytes_recv: 0,
            }));
            if (!state.streams[name]) state.streams[name] = { producers };
            else state.streams[name].producers = producers;
          }
          return send(res, 200, 'application/json', '{"ok":true}');
        }
        return send(res, 200, 'application/json', JSON.stringify(state.streams));
      }
      // Cloud-event UI scenario: deterministic list/thumbnail/clip fixture.
      if (p === '/api/xiaomi/events') {
        logRequest('engine', req, url);
        const events = [
          { file_id: 'e1', day: '2026-12-07', time_str: '10:20:30', duration: 12,
            event_type: 'motion', img_url: '/api/xiaomi/events/img?tok=i1',
            clip_url: '/api/xiaomi/events/clip?tok=c1' },
          { file_id: 'e2', day: '2026-12-07', time_str: '09:15:00', duration: 8,
            event_type: 'ring', img_url: '/api/xiaomi/events/img?tok=i2',
            clip_url: '/api/xiaomi/events/clip?tok=c2' },
        ];
        return send(res, 200, 'application/json', JSON.stringify({ days: ['2026-12-07'], events }));
      }
      if (p === '/api/xiaomi/events/img') {
        logRequest('engine', req, url);
        // 1x1 transparent PNG.
        return send(res, 200, 'image/png', Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==', 'base64'));
      }
      if (p === '/api/xiaomi/events/clip') {
        logRequest('engine', req, url);
        return send(res, 200, 'application/json', JSON.stringify({ segments: [
          { url: '/api/xiaomi/events/seg?tok=s1', duration: 6 },
          { url: '/api/xiaomi/events/seg?tok=s2', duration: 6 },
        ] }));
      }
      if (p === '/api/xiaomi/events/seg') {
        logRequest('engine', req, url);
        return send(res, 200, 'video/mp4', Buffer.alloc(0));
      }
      if (p === '/api/xiaomi') {
        logRequest('engine', req, url);
        if (req.method === 'GET') {
          const id = url.searchParams.get('id');
          if (!id) return send(res, 200, 'application/json', JSON.stringify(state.user ? ['verify-user'] : []));
          if (state.xiaomiFails > 0) {
            state.xiaomiFails -= 1;
            return send(res, 500, 'text/plain', 'engine restarting');
          }
          const sources = state.dual ? [...SOURCES, dualSource()] : SOURCES;
          return send(res, 200, 'application/json', JSON.stringify({ sources }));
        }
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => send(res, 200, 'application/json', JSON.stringify({ ok: true, user: 'verify-user' })));
        return;
      }
      if (p === '/__imi/health') {
        logRequest('engine', req, url);
        return send(res, 200, 'application/json', JSON.stringify({ ok: true, service: state.gateway ? 'imi-gateway' : 'go2rtc', auth: state.gateway, recording: state.recording }));
      }
      if (p === '/__imi/logout') { logRequest('engine', req, url); return send(res, 200, 'application/json', '{"ok":true}'); }
      if (p === '/ptz') { logRequest('engine', req, url); return send(res, 200, 'application/json', '{"ok":true}'); }
      if (p === '/ptz/spec') { logRequest('engine', req, url); return send(res, 200, 'application/json', JSON.stringify({ ok: true, spec: { supported: true, dirs: ['up', 'down', 'left', 'right'], channel: 'miss' } })); }
      if (p === '/api/ws') return send(res, 404, 'text/plain', 'no player in verify');
      const rel = (p === '/' ? 'index.html' : p.replace(/^\/+/, '')).replace(/\?.*$/, '');
      const full = resolve(WEB, rel);
      if (!full.startsWith(WEB) || !existsSync(full)) return send(res, 404, 'text/plain', 'not found');
      send(res, 200, MIME[extname(full)] || 'application/octet-stream', readFileSync(full));
    });
    server.listen(WEB_PORT, '127.0.0.1', () => resolveListen(server));
  });
}

function startHelper() {
  return new Promise((resolveListen) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      logRequest('helper', req, url);
      const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' };
      if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
      if (url.pathname === '/health') return send(res, 200, 'application/json', JSON.stringify({ ok: true, service: 'qr-login' }), cors);
      if (url.pathname === '/rooms') {
        if (!state.rooms) return send(res, 200, 'application/json', JSON.stringify({ ok: false, error: 'no token' }), cors);
        return send(res, 200, 'application/json', JSON.stringify(roomsPayload()), cors);
      }
      if (url.pathname === '/qr/new') return send(res, 200, 'application/json', JSON.stringify({ ok: true, sid: 'verify-sid' }), cors);
      if (url.pathname === '/qr/image') return send(res, 200, 'image/png', Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nS8AAAAASUVORK5CYII=', 'base64'), cors);
      if (url.pathname === '/qr/status') return send(res, 200, 'application/json', JSON.stringify({ state: 'waiting' }), cors);
      if (url.pathname === '/qr/cancel') return send(res, 200, 'application/json', '{"ok":true}', cors);
      send(res, 404, 'application/json', '{"ok":false}', cors);
    });
    server.on('error', () => resolveListen(null));
    server.listen(HELPER_PORT, '127.0.0.1', () => resolveListen(server));
  });
}

export async function startMock() {
  const web = await startWeb();
  const helper = await startHelper();
  return {
    webPort: WEB_PORT,
    helperPort: helper ? HELPER_PORT : 0,
    log: () => state.log,
    reset,
    close: () => Promise.all([
      new Promise((r) => web.close(r)),
      helper ? new Promise((r) => helper.close(r)) : Promise.resolve(),
    ]),
  };
}
