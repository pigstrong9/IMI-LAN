// 继承 video-stream.js?v=<发布戳> 的查询串加载 video-rtc.js，避免二级 import 写死旧戳
// 导致浏览器长期沿用旧版播放器补丁（dispose / 去 STUN / MSE 生命周期）。
// 顶层 await 是 ES2022，Chromium/Edge/WebView 均支持；video-stream.js 以 type=module 加载。
const stamp = new URL(import.meta.url).search;
const {VideoRTC} = await import('./video-rtc.js' + stamp);

/**
 * This is example, how you can extend VideoRTC player for your app.
 * Also you can check this example: https://github.com/AlexxIT/WebRTC
 *
 * Copied from go2rtc (https://github.com/AlexxIT/go2rtc),
 * Copyright (c) 2022 Alexey Khit, MIT License — see THIRD_PARTY_NOTICES.md.
 */
class VideoStream extends VideoRTC {
    set divMode(value) {
        this.querySelector('.mode').innerText = value;
        this.querySelector('.status').innerText = '';
        if (value !== 'loading') {
            this.dispatchEvent(new CustomEvent('playmode', {detail: value}));
        }
    }

    set divError(value) {
        // 已经出画时忽略次要模式的报错，避免把正常画面标成错误
        if (this.video && this.video.readyState >= 2 && this.video.videoWidth > 0) return;
        // 安卓上 go2rtc 枚举网卡会被系统拒绝（netlinkrib），但本机回环 WebRTC 照常出画，
        // 这条提示对用户没有意义，不要盖在画面上。
        if (/netlinkrib: permission denied/i.test(String(value))) return;
        this.querySelector('.mode').innerText = 'error';
        this.querySelector('.status').innerText = value;
        this.dispatchEvent(new CustomEvent('playstatus', {detail: value}));
    }

    /**
     * Custom GUI
     */
    oninit() {
        console.debug('stream.oninit');
        super.oninit();

        this.innerHTML = `
        <style>
        video-stream {
            position: relative;
        }
        .info {
            position: absolute;
            top: 0;
            left: 0;
            right: 0;
            padding: 12px;
            color: white;
            display: flex;
            justify-content: space-between;
            pointer-events: none;
        }
        </style>
        <div class="info">
            <div class="status"></div>
            <div class="mode"></div>
        </div>
        `;

        const info = this.querySelector('.info');
        this.insertBefore(this.video, info);
    }

    onconnect() {
        console.debug('stream.onconnect');
        const result = super.onconnect();
        if (result) this.divMode = 'loading';
        return result;
    }

    ondisconnect() {
        console.debug('stream.ondisconnect');
        super.ondisconnect();
    }

    onopen() {
        console.debug('stream.onopen');
        const result = super.onopen();
        // 主通道是优先尝试的传输(有 MediaSource 时是 mse)。副通道(例如 mse
        // 正常播放时 webrtc 不支持 H.265)的失败不应冒到界面上。
        const primary = (result && result[0]) || '';

        this.onmessage['stream'] = msg => {
            console.debug('stream.onmessge', msg);
            switch (msg.type) {
                case 'error': {
                    const prefix = String(msg.value).split(':', 1)[0];
                    if (primary && prefix !== primary) return;
                    this.divError = msg.value;
                    break;
                }
                case 'mse':
                case 'hls':
                case 'mp4':
                case 'mjpeg':
                    this.divMode = msg.type.toUpperCase();
                    break;
            }
        };

        return result;
    }

    onclose() {
        console.debug('stream.onclose');
        return super.onclose();
    }

    onpcvideo(ev) {
        console.debug('stream.onpcvideo');
        super.onpcvideo(ev);

        if (this.pcState !== WebSocket.CLOSED) {
            this.divMode = 'RTC';
        }
    }
}

customElements.define('video-stream', VideoStream);
