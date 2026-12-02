// Registry of live <video> elements currently playing in CameraGrid cards.
// Viewer reuses these live streams so fullscreen camera switching is instant
// instead of opening a brand-new WebSocket/WebRTC/MSE session and waiting for
// the next keyframe.
const videos = new Map();

export function registerCardVideo(name, video) {
  if (!name) return;
  if (video) videos.set(name, video);
  else videos.delete(name);
}

export function unregisterCardVideo(name, video) {
  if (!name) return;
  if (!video || videos.get(name) === video) videos.delete(name);
}

export function getCardVideo(name) {
  const v = videos.get(name);
  if (!v) return null;
  if (!v.isConnected) {
    videos.delete(name);
    return null;
  }
  return v;
}
