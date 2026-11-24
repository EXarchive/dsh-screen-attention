/**
 * tests/geo-calibrate.mjs — 闭环实测"屏幕物理点 ↔ 页面 CSS 点"的映射
 *
 * 为什么不用窗口矩形推：Windows 客户区含浏览器标签栏/地址栏，客户区高 1489 而页面视口只有
 * 1364（差 125 物理 px），再叠加 DPI 1.5 与滚动条，推出来的比例 X/Y 能差 8%。
 *
 * 所以直接问系统：把鼠标移到屏幕点 P，页面 mousemove 事件会告诉我们对应的 clientX/clientY。
 * 两个点解线性映射，第三个点验证残差。全程不点击，无副作用。
 */
import { CDP } from '../core/cdp.mjs';
import { call as helperCall } from '../core/input/helper.mjs';

const say = (o) => console.log(JSON.stringify(o));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const cdp = await CDP.connect({ port: 9223 });

// 1 窗口移到屏幕内（原位置可能是 -32768）
const w = await cdp.send('Browser.getWindowForTarget', {}).catch(() => null);
if (w?.windowId) {
  await cdp.send('Browser.setWindowBounds', { windowId: w.windowId, bounds: { left: 60, top: 60, width: 1500, height: 1000, windowState: 'normal' } }).catch(() => null);
  await sleep(400);
}
say({ step: 'window', windowId: w?.windowId, bounds: (await cdp.send('Browser.getWindowBounds', { windowId: w.windowId }).catch(() => null))?.bounds });

// 2 找自己的 hwnd（按落点匹配，不按标题猜）
const list = (await helperCall('windows', {}))?.windows || [];
const own = list.map((x) => ({ ...x, d: Math.abs(x.x - 60) + Math.abs(x.y - 60) }))
  .filter((x) => Math.abs(x.x - 60) < 400 && Math.abs(x.y - 60) < 400)
  .sort((a, b) => a.d - b.d)[0];
if (!own) { say({ step: 'fail', err: 'own-window-not-found' }); process.exit(1); }
const rect = await helperCall('window_rect', { hwnd: own.hwnd });
say({ step: 'hwnd', hwnd: own.hwnd, title: String(own.title).slice(0, 40), client: rect?.client, window: rect?.window });

// 3 置顶 + 注入监听
await helperCall('topmost', { hwnd: own.hwnd, on: true }).catch(() => null);
await cdp.evaluate(`(() => { window.__saMM = []; if (!window.__saMMBound) { document.addEventListener('mousemove', (e) => { window.__saMM.push({ cx: e.clientX, cy: e.clientY, sx: e.screenX, sy: e.screenY }); if (window.__saMM.length > 40) window.__saMM.shift(); }, true); window.__saMMBound = true; } return 'ok'; })()`).catch(() => null);

const vp = await cdp.evaluate('JSON.stringify({ iw: innerWidth, ih: innerHeight, dpr: devicePixelRatio })').then(JSON.parse);
const lm = await cdp.send('Page.getLayoutMetrics');
const scaleByCd = lm.visualViewport.clientWidth / lm.cssVisualViewport.clientWidth;
say({ step: 'cdpScale', scaleByCd: +scaleByCd.toFixed(4), dpr: vp.dpr, iw: vp.iw, ih: vp.ih });

async function probeAt(sx, sy) {
  await cdp.evaluate(`window.__saMM.length = 0; 'cleared'`).catch(() => null);
  await helperCall('move', { x: sx, y: sy }).catch(() => null);
  for (let i = 0; i < 12; i++) {
    await sleep(60);
    const mm = await cdp.evaluate(`JSON.stringify(window.__saMM[window.__saMM.length - 1] || null)`).then((s) => JSON.parse(s)).catch(() => null);
    if (mm) return { screen: [sx, sy], css: [mm.cx, mm.cy], userScreen: [mm.sx, mm.sy] };
  }
  return null;
}

const c = rect.client;
const p1 = await probeAt(c.x + Math.round(c.w * 0.25), c.y + Math.round(c.h * 0.35));
const p2 = await probeAt(c.x + Math.round(c.w * 0.75), c.y + Math.round(c.h * 0.65));
if (!p1 || !p2) { say({ step: 'fail', err: 'no-mousemove-observed', p1, p2 }); process.exit(1); }
say({ step: 'samples', p1, p2 });

const dxs = p2.screen[0] - p1.screen[0], dys = p2.screen[1] - p1.screen[1];
const dxc = p2.css[0] - p1.css[0], dyc = p2.css[1] - p1.css[1];
if (!dxc || !dyc) { say({ step: 'fail', err: 'degenerate-sample' }); process.exit(1); }
const scaleX = dxs / dxc, scaleY = dys / dyc;
const originX = p1.screen[0] - p1.css[0] * scaleX;
const originY = p1.screen[1] - p1.css[1] * scaleY;
say({ step: 'solve', scaleX: +scaleX.toFixed(4), scaleY: +scaleY.toFixed(4), origin: [Math.round(originX), Math.round(originY)] });

// 4 第三点验证残差
const p3 = await probeAt(c.x + Math.round(c.w * 0.55), c.y + Math.round(c.h * 0.5));
if (p3) {
  const predX = originX + p3.css[0] * scaleX;
  const predY = originY + p3.css[1] * scaleY;
  const ex = Math.abs(predX - p3.screen[0]), ey = Math.abs(predY - p3.screen[1]);
  say({ step: 'residual', p3, predicted: [Math.round(predX), Math.round(predY)], err: [+ex.toFixed(1), +ey.toFixed(1)], ok: ex < 3 && ey < 3 });
  // 反向：CSS→屏幕 用它再算回 CSS，验证自洽
  const backCssX = (p3.screen[0] - originX) / scaleX;
  const backCssY = (p3.screen[1] - originY) / scaleY;
  say({ step: 'roundtrip', css: p3.css, back: [+backCssX.toFixed(1), +backCssY.toFixed(1)] });
}

await helperCall('topmost', { hwnd: own.hwnd, on: false }).catch(() => null);
try { cdp.close(); } catch { }
