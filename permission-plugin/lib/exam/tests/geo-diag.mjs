/**
 * tests/geo-diag.mjs — 坐标换算的真实数据（不猜，全打印）
 * 目的：找出 CSS 像素 → 屏幕像素 的可靠来源，确认 X/Y 比例为何不一致。
 */
import { CDP } from '../core/cdp.mjs';
import { call as helperCall } from '../core/input/helper.mjs';

const say = (o) => console.log(JSON.stringify(o, null, 0));
const cdp = await CDP.connect({ port: 9223 });

const page = await cdp.evaluate(`(() => JSON.stringify({
  innerW: innerWidth, innerH: innerHeight,
  outerW: outerWidth, outerH: outerHeight,
  screenX: screenX, screenY: screenY,
  dpr: devicePixelRatio,
  scrollX, scrollY,
  docClientW: document.documentElement.clientWidth,
  docClientH: document.documentElement.clientHeight,
  vv: visualViewport ? { w: visualViewport.width, h: visualViewport.height, scale: visualViewport.scale, pageLeft: visualViewport.pageLeft, pageTop: visualViewport.pageTop, offsetLeft: visualViewport.offsetLeft, offsetTop: visualViewport.offsetTop } : null,
}))()`).then(JSON.parse).catch((e) => ({ err: String(e.message || e) }));
say({ step: 'page', ...page });

const lm = await cdp.send('Page.getLayoutMetrics').catch(() => null);
if (lm) {
  say({
    step: 'layoutMetrics',
    cssLayoutViewport: lm.cssLayoutViewport,
    cssVisualViewport: lm.cssVisualViewport,
    layoutViewport: lm.layoutViewport,
    visualViewport: lm.visualViewport,
    contentSize: lm.cssContentSize || lm.contentSize,
  });
}

const win = await cdp.send('Browser.getWindowForTarget', {}).catch(() => null);
if (win?.windowId) {
  const b = await cdp.send('Browser.getWindowBounds', { windowId: win.windowId }).catch(() => null);
  say({ step: 'cdpWindow', windowId: win.windowId, bounds: b?.bounds || null });
}

// helper 视角的窗口矩形：找出自己这个（按位置匹配）
const ws = await helperCall('windows', {}).catch(() => null);
const cands = (ws?.windows || []).map((w) => ({ hwnd: w.hwnd, title: String(w.title).slice(0, 30), x: w.x, y: w.y, w: w.w, h: w.h }));
say({ step: 'helperWindows', count: cands.length, first: cands.slice(0, 6) });
for (const c of cands.slice(0, 6)) {
  const r = await helperCall('window_rect', { hwnd: c.hwnd }, { timeoutMs: 4000 }).catch(() => null);
  say({ step: 'rect', hwnd: c.hwnd, title: c.title, client: r?.client || null, window: r?.window || null, extra: r ? Object.keys(r) : null });
}

try { cdp.close(); } catch { }
