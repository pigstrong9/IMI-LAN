import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import {
  DEFAULT_SETTINGS, cachedRooms, initialSettings, loadJSON,
  migrateLegacySettings, saveMeta, savePaused, saveSettings,
} from '../lib/storage.js';
import { IS_TAURI } from '../lib/platform.js';
import { nextTheme, registerShellThemeHooks, resolvedDark, syncShellChrome } from '../lib/theme.js';

const AppContext = createContext(null);

function loadString(key, fallback = '') {
  try { return localStorage.getItem(key) || fallback; } catch { return fallback; }
}

function initialState() {
  // Legacy migration runs at provider init, not at module import, so merely
  // importing this module stays side-effect-free (test/SSR friendly).
  migrateLegacySettings();
  const storedMeta = loadJSON('imi.meta', {});
  const storedPaused = loadJSON('imi.paused', []);
  return {
    engine: null,
    engineOK: false,
    gateway: false,
    streams: {},
    reloadEpoch: 0,       // bumped when stream config changes, forces player reconnect
    // 持久化数据形状兜底：损坏的 localStorage 只退回默认值，不让 useReducer 初始化抛错白屏
    meta: storedMeta && typeof storedMeta === 'object' && !Array.isArray(storedMeta) ? storedMeta : {},
    region: loadString('imi.region', 'cn'),
    user: loadString('imi.user', ''),
    audioName: null,        // exclusive audio: only this camera negotiates audio
    cards: new Map(),       // name -> card controller (imperative, kept in a Map)
    pageHidden: false,
    devices: [],
    viewer: null,
    paused: new Set(Array.isArray(storedPaused) ? storedPaused.filter((n) => typeof n === 'string') : []),
    settings: initialSettings(),
    streamUrls: {},
    roomData: cachedRooms(),
  };
}

function reducer(state, action) {
  switch (action.type) {
    case 'patch':
      return { ...state, ...action.patch };
    case 'settings': {
      const settings = { ...state.settings, ...action.patch };
      if (action.persist !== false) saveSettings(settings);
      return { ...state, settings };
    }
    case 'settingsReplace': {
      const settings = action.settings;
      if (action.persist !== false) saveSettings(settings);
      return { ...state, settings };
    }
    case 'meta': {
      const meta = { ...state.meta, ...action.patch };
      if (action.persist !== false) saveMeta(meta);
      return { ...state, meta };
    }
    case 'metaReplace': {
      const meta = action.meta || {};
      if (action.persist !== false) saveMeta(meta);
      return { ...state, meta };
    }
    case 'paused': {
      const paused = new Set(state.paused);
      if (action.add) paused.add(action.name); else paused.delete(action.name);
      if (action.persist !== false) savePaused(paused);
      return { ...state, paused };
    }
    case 'pausedReplace': {
      const paused = new Set(action.names || []);
      if (action.persist !== false) savePaused(paused);
      return { ...state, paused };
    }
    case 'audio':
      return { ...state, audioName: action.name || null };
    case 'streams':
      return { ...state, streams: action.streams || {} };
    case 'reload':
      return { ...state, reloadEpoch: (state.reloadEpoch || 0) + 1 };
    case 'streamUrls':
      return { ...state, streamUrls: action.urls || {} };
    case 'card': {
      const cards = new Map(state.cards);
      if (action.controller) cards.set(action.name, action.controller);
      else cards.delete(action.name);
      return { ...state, cards };
    }
    default:
      return state;
  }
}

export function AppProvider({ children }) {
  const [state, dispatch] = useReducer(reducer, undefined, initialState);

  // Keep a ref so imperative callbacks always see the latest state.
  const stateRef = useRef(state);
  stateRef.current = state;

  // ---- Theme: effective dark mode derived from settings + system/shell ----
  const [systemDark, setSystemDark] = useState(() => resolvedDark(state.settings.theme));
  const mode = state.settings.theme || DEFAULT_SETTINGS.theme;
  const dark = mode === 'auto' ? systemDark : mode === 'dark';

  const applyTheme = useCallback((nextMode, persist = true) => {
    dispatch({ type: 'settings', patch: { theme: nextMode }, persist });
    setSystemDark(resolvedDark(nextMode));
  }, []);

  const resyncAutoTheme = useCallback(() => {
    if ((stateRef.current.settings.theme || 'auto') !== 'auto') return;
    setSystemDark(resolvedDark('auto'));
  }, []);

  useEffect(() => registerShellThemeHooks(resyncAutoTheme), [resyncAutoTheme]);

  // matchMedia fallback for browsers (shell pushes values via the hooks above).
  useEffect(() => {
    if (typeof matchMedia === 'undefined') return undefined;
    const mq = matchMedia('(prefers-color-scheme: dark)');
    const handler = () => {
      // Shell-provided value takes priority; see theme.js shellDark.
      setSystemDark(resolvedDark('auto'));
    };
    mq.addEventListener?.('change', handler);
    return () => mq.removeEventListener?.('change', handler);
  }, []);

  useLayoutEffect(() => {
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    document.documentElement.classList.toggle('dark', !!dark);
    syncShellChrome(dark);
  }, [dark]);

  // Whole-UI zoom. 0 = platform default (CSS media query handles tablets);
  // a positive value overrides it and scales text, icons, spacing and video
  // together. useLayoutEffect avoids a visible jump after settings changes.
  useLayoutEffect(() => {
    const scale = Number(state.settings.uiScale);
    document.body.style.zoom = Number.isFinite(scale) && scale > 0 ? String(scale) : '';
  }, [state.settings.uiScale]);

  // Android shell keep-screen bridge (legacy applyKeepScreen).
  useEffect(() => {
    try { window.IMIShell?.setKeepScreenOn?.(state.settings.keepScreen !== false); } catch { /* noop */ }
  }, [state.settings.keepScreen]);

  const cycleTheme = useCallback(() => applyTheme(nextTheme(stateRef.current.settings.theme || 'auto')), [applyTheme]);

  // ---- Toast ----
  const [toastState, setToastState] = useState({ message: '', error: false, visible: false });
  const toastTimer = useRef(0);
  const toast = useCallback((message, isError = false) => {
    setToastState({ message, error: !!isError, visible: true });
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToastState((s) => ({ ...s, visible: false })), 3200);
  }, []);
  useEffect(() => () => clearTimeout(toastTimer.current), []);

  const value = useMemo(() => ({
    state, stateRef, dispatch,
    dark, themeMode: mode, applyTheme, cycleTheme, resyncAutoTheme,
    toast, toastState,
    isTauri: IS_TAURI,
  }), [state, dark, mode, applyTheme, cycleTheme, resyncAutoTheme, toast, toastState]);

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

export function useApp() {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error('useApp must be used inside <AppProvider>');
  return ctx;
}
