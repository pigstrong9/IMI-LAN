// 等待自定义元素注册，带超时。
//
// `customElements.whenDefined(name)` 对合法标签名只会 resolve、不会 reject
// （仅非法名字才以 SyntaxError reject）。如果 script 的 load 已触发但元素
// 永不注册（例如 video-stream.js 的顶层 await import('./video-rtc.js') 失败：
// Chromium 仍会触发 module 的 load 事件，error 不触发），只等 whenDefined 会
// 永久挂起。这里加超时出口，让调用方进入失败态并清掉可重试的缓存。
export function whenDefinedWithTimeout(customElements, name, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    if (!customElements || typeof customElements.whenDefined !== 'function') {
      reject(new Error('customElements unavailable'));
      return;
    }
    if (typeof customElements.get === 'function' && customElements.get(name)) {
      resolve();
      return;
    }
    let settled = false;
    let timer = null;
    const done = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn(value);
    };
    timer = setTimeout(() => done(reject, new Error(`${name} not defined within ${timeoutMs}ms`)), timeoutMs);
    try {
      customElements.whenDefined(name).then(
        (v) => done(resolve, v),
        (e) => done(reject, e),
      );
    } catch (e) {
      done(reject, e);
    }
  });
}
