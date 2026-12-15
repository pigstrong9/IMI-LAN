import React from 'react';
import VideoStreamElement from '../player/VideoStreamElement.jsx';
import { HAS_SHELL, IS_TAURI } from '../lib/platform.js';

/**
 * 壳里视频固定走 MSE（H.265 与弱网更稳，见 pickPlayerMode），但 MSE 的 mp4
 * 只带得动 AAC，厂商 App 多为 PCMA(G.711) —— 这也是安卓端「有画面没声音」的根因。
 *
 * 解法：视频继续 MSE 不动，声音单独开一路「纯音频 WebRTC」。WebRTC 原生支持
 * PCMA/PCMU/Opus，不需要转码；因为不动视频播放器，开/关声音不会重建画面。
 * 视频播放器在壳里恒为静音，出声只由这一路负责，避免双份声音。
 */
export default function AudioBridge({ name }) {
  if (!(HAS_SHELL || IS_TAURI)) return null;
  if (!name) return null;
  return (
    <div className="audio-bridge" aria-hidden="true">
      <VideoStreamElement
        key={name}
        name={name}
        mode="webrtc"
        media="audio"
        muted={false}
      />
    </div>
  );
}
