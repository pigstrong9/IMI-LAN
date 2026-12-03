// Room helpers shared by the sidebar, the grid scope filter and the stage title.

export function fallbackRoomLabel() {
  // A camera nickname is not a room. Without cloud/device room data every
  // camera would become its own "room" of size 1, so grouping them all under
  // 未分组 keeps room selection showing every camera.
  return '未分组';
}

export function roomDevice(state, name) {
  const did = state.meta[name]?.did;
  if (!did || !state.roomData?.devices) return null;
  return state.roomData.devices.find((d) => String(d.did) === String(did)) || null;
}

export function roomLabel(state, name) {
  const device = roomDevice(state, name);
  if (device?.room) return device.room;
  const metaRoom = state.meta[name]?.room;
  if (metaRoom) return metaRoom;
  return fallbackRoomLabel();
}

export function cameraOnline(state, name, liveState) {
  if (liveState) return true;
  const device = roomDevice(state, name);
  if (device) return !!device.online;
  return true;
}

/** Group cameras by room label -> [label, cameras[]], shared by the sidebar and
 *  the phone room menu so both always show the same rooms and counts. */
export function groupCameras(cameras, state) {
  const map = new Map();
  for (const cam of cameras) {
    const label = roomLabel(state, cam.name);
    if (!map.has(label)) map.set(label, []);
    map.get(label).push(cam);
  }
  return [...map.entries()];
}
