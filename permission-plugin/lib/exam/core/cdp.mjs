/**
 * core/cdp.mjs — 零依赖 CDP 客户端（Node 22+ 原生 WebSocket / fetch）
 *
 * 设计约束（来自实战踩坑）：
 * 1. 每个 pending 必须带自己的 timer，收到结果时 clearTimeout 且 timer.unref()。
 *    否则 Node 事件循环被钉住，一次调用卡满超时（历史上每次 60 秒）。
 * 2. 只连已有端口，不负责拉起浏览器——启动是 browser.mjs 的事。
 * 3. 默认连 page target（不是 browser target）；需要浏览器级操作时显式要 browser。
 */

const DEFAULT_TIMEOUT = 15000;

export class CDPError extends Error {
  constructor(message, detail) {
    super(message);
    this.name = 'CDPError';
    this.detail = detail || null;
  }
}

export class CDP {
  constructor(ws, meta) {
    this.ws = ws;
    this.meta = meta || {};
    this.seq = 0;
    this.pending = new Map();
    this.listeners = new Map();
    this.closed = false;
    this._wire();
  }

  static async connect({ host = '127.0.0.1', port = 9222, timeoutMs = 6000, target = 'page', targetUrlIncludes = null } = {}) {
    const base = `http://${host}:${port}`;
    let list;
    try {
      const r = await fetch(`${base}/json/list`, { signal: AbortSignal.timeout(timeoutMs) });
      if (!r.ok) throw new CDPError(`/json/list HTTP ${r.status}`);
      list = await r.json();
    } catch (e) {
      throw new CDPError(`连不上 CDP 端口 ${host}:${port}（浏览器没起或端口错）`, String(e && e.message || e));
    }
    const pages = list.filter(t => t.type === 'page' && t.webSocketDebuggerUrl);
    let pick = null;
    if (targetUrlIncludes) pick = pages.find(p => (p.url || '').includes(targetUrlIncludes)) || null;
    if (!pick) pick = pages[0] || null;
    if (!pick) {
      const any = list.find(t => t.webSocketDebuggerUrl);
      if (!any) throw new CDPError('CDP 里没有可连接 target');
      pick = any;
    }
    const ws = new WebSocket(pick.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new CDPError('WebSocket 握手超时')), timeoutMs);
      t.unref && t.unref();
      ws.addEventListener('open', () => { clearTimeout(t); resolve(); }, { once: true });
      ws.addEventListener('error', (ev) => { clearTimeout(t); reject(new CDPError('WebSocket 连接被拒', String(ev && ev.message || ''))); }, { once: true });
    });
    const cdp = new CDP(ws, { host, port, targetId: pick.id, url: pick.url });
    await cdp.send('Page.enable').catch(() => {});
    await cdp.send('Runtime.enable').catch(() => {});
    await cdp.send('DOM.enable').catch(() => {});
    return cdp;
  }

  _wire() {
    this.ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch { return; }
      if (msg.id != null) {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        if (p.timer) clearTimeout(p.timer);
        if (msg.error) p.reject(new CDPError(`${p.method} 失败: ${msg.error.message}`, msg.error));
        else p.resolve(msg.result);
        return;
      }
      const hs = this.listeners.get(msg.method);
      if (hs) for (const h of hs) { try { h(msg.params); } catch { } }
    });
    const onClose = () => {
      this.closed = true;
      for (const [, p] of this.pending) {
        if (p.timer) clearTimeout(p.timer);
        p.reject(new CDPError('连接已关闭'));
      }
      this.pending.clear();
    };
    this.ws.addEventListener('close', onClose);
    this.ws.addEventListener('error', onClose);
  }

  on(method, handler) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(handler);
    return () => this.listeners.get(method).delete(handler);
  }

  send(method, params = {}, { timeoutMs = DEFAULT_TIMEOUT, sessionId } = {}) {
    if (this.closed) return Promise.reject(new CDPError('连接已关闭'));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new CDPError(`${method} 超时 ${timeoutMs}ms`, { method, params }));
      }, timeoutMs);
      timer.unref && timer.unref();
      this.pending.set(id, { resolve, reject, timer, method });
      const payload = { id, method, params };
      if (sessionId) payload.sessionId = sessionId;
      try { this.ws.send(JSON.stringify(payload)); } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new CDPError('发送失败', String(e && e.message)));
      }
    });
  }

  // ── 求值 ──────────────────────────────────────────────────────────────

  async evaluate(expression, { timeoutMs = DEFAULT_TIMEOUT, awaitPromise = true } = {}) {
    const r = await this.send('Runtime.evaluate', {
      expression, returnByValue: true, awaitPromise,
      userGesture: true, includeCommandLineAPI: false,
    }, { timeoutMs });
    if (r.exceptionDetails) {
      throw new CDPError('页面内 JS 抛错: ' + (r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text), r.exceptionDetails);
    }
    return r.result ? r.result.value : undefined;
  }

  /** 列出全部 frame（含嵌套），返回 [{frameId,parentId,url,name,depth}] */
  async frames() {
    const tree = await this.send('Page.getFrameTree');
    const out = [];
    const walk = (node, depth) => {
      const f = node.frame;
      out.push({ frameId: f.id, parentId: f.parentId || null, url: f.url || '', name: f.name || '', depth });
      for (const c of node.childFrames || []) walk(c, depth + 1);
    };
    walk(tree.frameTree, 0);
    return out;
  }

  /** 在指定 frame 里求值：给 frameId 或 url 子串。用 isolated world，不污染页面主世界。 */
  async evaluateInFrame({ frameId, urlIncludes } = {}, expression, opts = {}) {
    let fid = frameId;
    if (!fid) {
      if (!urlIncludes) throw new CDPError('evaluateInFrame 需要 frameId 或 urlIncludes');
      const fs = await this.frames();
      const hit = fs.find(f => (f.url || '').includes(urlIncludes));
      if (!hit) throw new CDPError(`没有匹配 "${urlIncludes}" 的 frame`, { frames: fs.map(f => f.url.slice(0, 120)) });
      fid = hit.frameId;
    }
    const { executionContextId } = await this.send('Page.createIsolatedWorld', {
      frameId: fid, worldName: 'exam-autopilot', grantUniveralAccess: false,
    });
    const r = await this.send('Runtime.evaluate', {
      expression, contextId: executionContextId, returnByValue: true,
      awaitPromise: opts.awaitPromise !== false, userGesture: true,
    }, { timeoutMs: opts.timeoutMs || DEFAULT_TIMEOUT });
    if (r.exceptionDetails) {
      throw new CDPError('frame 内 JS 抛错: ' + (r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text), r.exceptionDetails);
    }
    return r.result ? r.result.value : undefined;
  }

  // ── 导航 ──────────────────────────────────────────────────────────────

  async nav(url, { waitMs = 1200, timeoutMs = 45000 } = {}) {
    const done = new Promise((resolve) => {
      const off = this.on('Page.loadEventFired', () => { off(); resolve(true); });
      const t = setTimeout(() => { off(); resolve(false); }, timeoutMs);
      t.unref && t.unref();
    });
    await this.send('Page.navigate', { url }, { timeoutMs: 20000 });
    await done;
    if (waitMs) await sleep(waitMs);
    return this.url();
  }

  async url() {
    try {
      const r = await this.evaluate('location.href');
      return r;
    } catch { return null; }
  }

  async title() {
    try { return await this.evaluate('document.title'); } catch { return null; }
  }

  // ── 输入 ──────────────────────────────────────────────────────────────

  async mouseMove(x, y) {
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' });
  }

  async mouseClick(x, y, { button = 'left', clickCount = 1, holdMs = 0 } = {}) {
    const xi = Math.round(x), yi = Math.round(y);
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: xi, y: yi, button: 'none' });
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: xi, y: yi, button, clickCount, buttons: button === 'left' ? 1 : 2 });
    if (holdMs > 0) await sleep(holdMs);
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: xi, y: yi, button, clickCount, buttons: 0 });
  }

  async key(text) {
    for (const ch of String(text)) {
      await this.send('Input.dispatchKeyEvent', { type: 'char', text: ch });
    }
  }

  async press(key, { code, keyCode, modifiers = 0 } = {}) {
    await this.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code: code || key, windowsVirtualKeyCode: keyCode || 0, modifiers });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code: code || key, windowsVirtualKeyCode: keyCode || 0, modifiers });
  }

  async screenshot({ path = null, fullPage = false } = {}) {
    let clip;
    if (fullPage) {
      const m = await this.send('Page.getLayoutMetrics');
      const cs = m.cssContentSize || m.contentSize;
      clip = { x: 0, y: 0, width: Math.ceil(cs.width), height: Math.min(Math.ceil(cs.height), 12000), scale: 1 };
    }
    const r = await this.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: !!fullPage, ...(clip ? { clip } : {}) }, { timeoutMs: 30000 });
    return { base64: r.data, path };
  }

  close() {
    try { this.ws.close(); } catch { }
    this.closed = true;
  }
}

export const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/** 带重试的求值：页面切换/渲染竞争时用 */
export async function evaluateRetry(cdp, expression, { tries = 4, gapMs = 400, ...opts } = {}) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try { return await cdp.evaluate(expression, opts); } catch (e) { lastErr = e; await sleep(gapMs * (i + 1)); }
  }
  throw lastErr;
}
