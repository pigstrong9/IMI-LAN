import React from 'react';

// Consistent 1.7px stroke line icons (Phosphor/Heroicons-like), sized via CSS.
// Decorative icons beside text are aria-hidden; icon-only buttons get labels at call site.
const base = {
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.7,
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
};

function Svg({ children, size = 18, ...rest }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} aria-hidden="true" {...base} {...rest}>
      {children}
    </svg>
  );
}

// Brand mark matching desktop/assets/icon.png & Android ic_launcher_foreground.xml
export const IconIris = ({ size = 36, ...rest }) => (
  <svg viewBox="0 0 64 64" width={size} height={size} aria-hidden="true" {...rest}>
    <rect width="64" height="64" fill="#0b0f14" />
    <circle cx="32" cy="32" r="17" fill="none" stroke="#38d39f" strokeWidth="9" />
    <circle cx="32" cy="32" r="3.8" fill="#22b8cf" />
  </svg>
);
export const IconCamera = (p) => <Svg {...p}><rect x="3" y="6" width="13" height="12" rx="2" /><path d="M16 10l5-3v10l-5-3" /><circle cx="9.5" cy="12" r="2" /></Svg>;
export const IconBed = (p) => <Svg {...p}><path d="M3 18v-6.5h18V18M3 11.5V7M21 11.5V7M3 18v2M21 18v2" /><path d="M6 11.5V9.5h5v2M11 11.5V9.5h5v2" /></Svg>;
export const IconSofa = (p) => <Svg {...p}><path d="M5 11V8.5A1.5 1.5 0 0 1 6.5 7h11A1.5 1.5 0 0 1 19 8.5V11" /><path d="M3.5 11.5A1.5 1.5 0 0 1 5 10a1.5 1.5 0 0 1 1.5 1.5V14h11v-2.5A1.5 1.5 0 0 1 19 10a1.5 1.5 0 0 1 1.5 1.5V18h-17v-6.5Z" /><path d="M5 18v1.5M19 18v1.5" /></Svg>;
export const IconDoor = (p) => <Svg {...p}><path d="M5 20V4.5h12V20M3 20h18M14.5 12h.1" /></Svg>;
export const IconGrid = (p) => <Svg {...p}><rect x="3.5" y="4.5" width="17" height="15" rx="2" /><path d="M12 4.5v15M3.5 12h17" /></Svg>;
export const IconPlus = (p) => <Svg {...p}><path d="M12 5v14M5 12h14" strokeWidth={2} /></Svg>;
export const IconSettings = (p) => <Svg {...p}><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1-2.8 2.8-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.6v.2h-4v-.2a1.7 1.7 0 0 0-1-1.6 1.7 1.7 0 0 0-1.9.3l-.1.1L4.2 17l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.6-1H3v-4h.2a1.7 1.7 0 0 0 1.6-1 1.7 1.7 0 0 0-.3-1.9L4.2 7 7 4.2l.1.1a1.7 1.7 0 0 0 1.9.3A1.7 1.7 0 0 0 10 3V3h4v.2a1.7 1.7 0 0 0 1 1.6 1.7 1.7 0 0 0 1.9-.3l.1-.1L19.8 7l-.1.1a1.7 1.7 0 0 0-.3 1.9 1.7 1.7 0 0 0 1.6 1h.2v4h-.2a1.7 1.7 0 0 0-1.6 1Z" /></Svg>;
export const IconSun = (p) => <Svg {...p}><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" /></Svg>;
export const IconMoon = (p) => <Svg {...p}><path d="M20 14.5A8.5 8.5 0 0 1 9.5 4 8.5 8.5 0 1 0 20 14.5Z" /></Svg>;
export const IconAuto = (p) => <Svg {...p}><circle cx="12" cy="12" r="8" /><path d="M12 4a8 8 0 0 1 0 16Z" fill="currentColor" stroke="none" opacity=".35" /></Svg>;
export const IconChevron = (p) => <Svg {...p}><path d="M7 10l5 5 5-5" /></Svg>;
export const IconPanelLeftClose = (p) => <Svg {...p}><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M9 4v16" /><path d="M16 10l-2 2 2 2" /></Svg>;
export const IconPanelLeftOpen = (p) => <Svg {...p}><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M9 4v16" /><path d="M14 10l2 2-2 2" /></Svg>;
export const IconLock = (p) => <Svg {...p}><rect x="5" y="10" width="14" height="10" rx="2" /><path d="M8 10V7a4 4 0 0 1 8 0v3" /></Svg>;
export const IconLogout = (p) => <Svg {...p}><path d="M10 5H6a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h4" /><path d="M15 8l4 4-4 4" /><path d="M19 12H9" /></Svg>;
export const IconMute = (p) => <Svg {...p}><path d="M4 9.5h3l4-3.5v12l-4-3.5H4v-5Z" /><path d="M16 9l5 6M21 9l-5 6" /></Svg>;
export const IconVolume = (p) => <Svg {...p}><path d="M4 9.5h3l4-3.5v12l-4-3.5H4v-5Z" /><path d="M15 9a4 4 0 0 1 0 6M17.5 6.5a7.5 7.5 0 0 1 0 11" /></Svg>;
export const IconShot = (p) => <Svg {...p}><rect x="3.5" y="7" width="17" height="12" rx="2" /><circle cx="12" cy="13" r="2.8" /></Svg>;
export const IconExpand = (p) => <Svg {...p}><path d="M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5" /></Svg>;
export const IconSort = (p) => <Svg {...p}><path d="M4 7h10M4 12h10M4 17h10M18 4v16M15 7l3-3 3 3M15 17l3 3 3-3" /></Svg>;
export const IconRefresh = (p) => <Svg {...p}><path d="M20 12a8 8 0 1 1-2.6-5.9M20 4v5h-5" /></Svg>;
export const IconTrash = (p) => <Svg {...p}><path d="M4 7h16M9 7V4.5h6V7M6.5 7l1 13h9l1-13M10 11v5M14 11v5" /></Svg>;
export const IconZoom = (p) => <Svg {...p}><circle cx="10.5" cy="10.5" r="6" /><path d="M15 15l5 5M8 10.5h5M10.5 8v5" /></Svg>;
export const IconPtz = (p) => <Svg {...p}><path d="M12 5v14M5 12h14M12 5l-2 2M12 5l2 2M12 19l-2-2M12 19l2-2M5 12l2-2M5 12l2 2M19 12l-2-2M19 12l-2 2" /></Svg>;
export const IconPause = (p) => <Svg {...p}><rect x="7" y="5" width="3.2" height="14" rx="1" /><rect x="13.8" y="5" width="3.2" height="14" rx="1" /></Svg>;
export const IconPlay = (p) => <Svg {...p}><path d="M8 5.5v13l11-6.5-11-6.5Z" /></Svg>;
export const IconMore = (p) => <Svg {...p}><circle cx="5.5" cy="12" r="1.4" fill="currentColor" stroke="none" /><circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none" /><circle cx="18.5" cy="12" r="1.4" fill="currentColor" stroke="none" /></Svg>;

export function roomIcon(label) {
  if (/卧|床|主卧|次卧/.test(label)) return IconBed;
  if (/餐|厨|饭/.test(label)) return IconSofa;
  if (/客厅|沙发|起居|厅/.test(label)) return IconSofa;
  if (/儿童|宝宝|婴儿|nursery/i.test(label)) return IconCamera;
  if (/门|玄关|入户|阳台|院|花园/.test(label)) return IconDoor;
  return IconCamera;
}

export const LAYOUT_ICONS = {
  '1x1': (p) => <Svg {...p}><rect x="3.5" y="4.5" width="17" height="15" rx="2" /></Svg>,
  '1x2': (p) => <Svg {...p}><rect x="3.5" y="4.5" width="17" height="15" rx="2" /><path d="M3.5 12h17" /></Svg>,
  '2x2': (p) => <Svg {...p}><rect x="3.5" y="4.5" width="17" height="15" rx="2" /><path d="M12 4.5v15M3.5 12h17" /></Svg>,
  '3x2': (p) => <Svg {...p}><rect x="3.5" y="4.5" width="17" height="15" rx="2" /><path d="M9 4.5v15M15 4.5v15M3.5 12h17" /></Svg>,
  '3x3': (p) => <Svg {...p}><rect x="3.5" y="4.5" width="17" height="15" rx="2" /><path d="M9 4.5v15M15 4.5v15M3.5 9.5h17M3.5 14.5h17" /></Svg>,
  all: (p) => <Svg {...p}><rect x="3.5" y="4.5" width="17" height="15" rx="2" /><path d="M8.5 4.5v15M15.5 4.5v15M3.5 9.5h17M3.5 14.5h17" /></Svg>,
};
