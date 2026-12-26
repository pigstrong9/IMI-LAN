// 旧网关把省略 enabled 的摄像头对象当作关闭。只附带本次编辑的摄像头名称，
// 不用其他摄像头的旧快照补全开关，也不在全局设置中发送摄像头列表。
export function recordingPatch(patch, meta, partial) {
  if (!patch.cameras) return patch;
  const cameras = {};
  for (const [name, value] of Object.entries(patch.cameras)) {
    const change = typeof value === 'boolean' ? { enabled: value } : value;
    if (!partial && typeof change.enabled !== 'boolean') {
      throw new Error('当前版本不支持单独修改此设置');
    }
    const label = meta?.[name]?.name;
    cameras[name] = label && label !== name ? { label, ...change } : change;
  }
  return { ...patch, cameras };
}
