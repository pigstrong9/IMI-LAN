// Runtime version reported by the fnOS gateway (/__imi/health → version).
//
// fnOS and plain browsers carry neither ?appVer (Electron) nor the Android UA
// marker, so without this they can never compare versions and the update check
// degrades to a bare link. The gateway compiles its version in; api.js records
// it during the one health probe the app already performs at startup, and
// update.js reads it as the last fallback. Kept in its own module so update.js
// never has to import api.js (which would drag the whole client in).

let gatewayVersion = '';

export function setGatewayVersion(value) {
  const v = String(value ?? '').trim();
  // "dev" is what an uninjected gateway build reports; treat it as unknown so
  // we don't compare "dev" against a release tag and call it up to date.
  if (!v || v.toLowerCase() === 'dev') return;
  gatewayVersion = v;
}

export function getGatewayVersion() {
  return gatewayVersion;
}
