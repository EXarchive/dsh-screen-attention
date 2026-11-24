/**
 * core/input/geometry.mjs — 页面坐标 → 屏幕物理坐标（闭环实测版）
 *
 * 为什么不用"窗口矩形 ÷ CSS 尺寸"推：
 *   helper 的客户区是 Windows 客户区，含浏览器标签栏+地址栏（实测高 1489 vs 页面视口 1364，
 *   差 125 物理 px）；再叠 DPI 1.5 与滚动条，推出来的 X/Y 比例能差 8%，原点 Y 能差 122px。
 *   历史上"坐标差 100/84px 必然点空"就是这个量级。
 *
 * 所以改成问系统本身：
 *   把鼠标真移到屏幕点 P（helper.move，不点击）→ 页面 mousemove 事件给出对应 clientX/clientY
 *   两点解出线性映射 (scaleX, scaleY, origin)，第三点验证残差。
 * 判据（任一不过就拒点）：
 *   1 采到 ≥2 个点且两点在页面里分得开（各轴差 > 100 CSS px）
 *   2 X/Y 比例差 < 2%（同源缩放应一致）
 *   3 第三点残差 < 3 物理 px
 *   4 换算后的点落在视口内
 */
import { call as helperCall } from './helper.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 列出系统窗口（helper 视角，含客户区矩形与前台标记） */
export async function listWindows() {
  const d = await helperCall('windows', {}, { timeoutMs: 6000 });
  return (d?.windows || []).filter((w) => w.w >= 200 && w.h >= 120);
}

/** 按"客户区原点落在给定位置附近"找自己的窗口（位置是我们刚设的，比标题可靠） */
export async function findWindowNear({ x, y, tol = 400, titleHint = '' } = {}) {
  const list = await listWindows();
  const cands = list
    .map((w) => ({ ...w, d: Math.abs(w.x - x) + Math.abs(w.y - y) }))
    .filter((w) => Math.abs(w.x - x) <= tol && Math.abs(w.y - y) <= tol)
    .sort((a, b) => a.d - b.d);
  if (!cands.length) return null;
  if (titleHint) {
    const byTitle = cands.find((w) => String(w.title || '').includes(titleHint));
    if (byTitle) return byTitle;
  }
  return cands[0];
}

/** 在页面里挂 mousemove 监听（只记最后一条，避免堆积） */
async function armProbe(cdp) {
  await cdp.evaluate(`(() => {
    window.__saMM = [];
    if (!window.__saMMBound) {
      document.addEventListener('mousemove', (e) => {
        window.__saMM.push({ cx: e.clientX, cy: e.clientY });
        if (window.__saMM.length > 20) window.__saMM.shift();
      }, true);
      window.__saMMBound = true;
    }
    return 'ok';
  })()`).catch(() => null);
}

/** 把一个屏幕点移过去，读页面给出的 CSS 点 */
async function probeAt(cdp, sx, sy, { tries = 12, gapMs = 60 } = {}) {
  await cdp.evaluate(`window.__saMM.length = 0; 'cleared'`).catch(() => null);
  await helperCall('move', { x: Math.round(sx), y: Math.round(sy) }).catch(() => null);
  for (let i = 0; i < tries; i++) {
    await sleep(gapMs);
    const mm = await cdp.evaluate(`JSON.stringify(window.__saMM[window.__saMM.length - 1] || null)`)
      .then((s) => JSON.parse(s)).catch(() => null);
    if (mm) return { screen: [Math.round(sx), Math.round(sy)], css: [mm.cx, mm.cy] };
  }
  return null;
}

/**
 * 闭环校准：得到 {scaleX, scaleY, originX, originY} 以及样本与残差。
 * @param cdp
 * @param hwnd 目标窗口（必须先置顶，否则鼠标事件会进别的窗口）
 */
export async function calibrate(cdp, hwnd) {
  const rect = await helperCall('window_rect', { hwnd }, { timeoutMs: 6000 }).catch(() => null);
  const c = rect?.client;
  if (!c || !(c.w > 0) || !(c.h > 0)) return { ok: false, err: 'client-rect-unavailable' };

  const vp = await cdp.evaluate('JSON.stringify({ iw: innerWidth, ih: innerHeight, dpr: devicePixelRatio, sx: scrollX, sy: scrollY })')
    .then((s) => JSON.parse(s)).catch(() => null);
  if (!vp || !(vp.iw > 0)) return { ok: false, err: 'inner-size-unavailable' };

  await armProbe(cdp);
  // 三点：两点解映射，一点验残差。取客户区内 1/4~3/4 范围，避开边缘 UI
  const pts = [
    [c.x + Math.round(c.w * 0.25), c.y + Math.round(c.h * 0.35)],
    [c.x + Math.round(c.w * 0.75), c.y + Math.round(c.h * 0.65)],
    [c.x + Math.round(c.w * 0.55), c.y + Math.round(c.h * 0.50)],
  ];
  const got = [];
  for (const [sx, sy] of pts) {
    const g = await probeAt(cdp, sx, sy);
    if (g) got.push(g);
  }
  if (got.length < 2) return { ok: false, err: 'probe-no-mousemove', got };

  const [p1, p2] = got;
  const dxs = p2.screen[0] - p1.screen[0], dys = p2.screen[1] - p1.screen[1];
  const dxc = p2.css[0] - p1.css[0], dyc = p2.css[1] - p1.css[1];
  if (Math.abs(dxc) < 100 || Math.abs(dyc) < 100) return { ok: false, err: 'probe-points-too-close', got };

  const scaleX = dxs / dxc, scaleY = dys / dyc;
  const originX = p1.screen[0] - p1.css[0] * scaleX;
  const originY = p1.screen[1] - p1.css[1] * scaleY;

  // X/Y 比例应一致（同一窗口同一缩放）
  const ratioDrift = Math.abs(scaleX - scaleY) / Math.max(scaleX, scaleY);
  if (ratioDrift > 0.02) {
    return { ok: false, err: 'scale-xy-mismatch', scaleX, scaleY, ratioDrift, got };
  }

  let residual = null;
  if (got[2]) {
    const predX = originX + got[2].css[0] * scaleX;
    const predY = originY + got[2].css[1] * scaleY;
    const ex = Math.abs(predX - got[2].screen[0]);
    const ey = Math.abs(predY - got[2].screen[1]);
    residual = { ex: +ex.toFixed(2), ey: +ey.toFixed(2) };
    if (ex > 3 || ey > 3) return { ok: false, err: 'residual-too-large', residual, got, scaleX, scaleY };
  }

  return {
    ok: true,
    scaleX, scaleY, originX, originY,
    hwnd,
    client: c,
    viewport: { w: vp.iw, h: vp.ih },
    dpr: vp.dpr,
    residual,
    samples: got.length,
    at: Date.now(),
  };
}

/** CSS/视口坐标 → 屏幕坐标 */
export function toScreen(geo, x, y, { pad = 0 } = {}) {
  if (!geo || !geo.ok) return { ok: false, err: (geo && geo.err) || 'geometry-unavailable' };
  const sx = Math.round(geo.originX + x * geo.scaleX);
  const sy = Math.round(geo.originY + y * geo.scaleY);
  const vw = geo.viewport?.w || 0, vh = geo.viewport?.h || 0;
  if (vw && vh) {
    if (x < -pad || y < -pad || x > vw + pad || y > vh + pad) {
      return { ok: false, err: 'outside-viewport', css: [x, y], viewport: geo.viewport };
    }
  }
  return { ok: true, x: sx, y: sy, geo };
}

/** 换算往返自洽检查（发现坐标系颠倒/缩放错位） */
export function roundTripError(geo, cssX, cssY) {
  const s = toScreen(geo, cssX, cssY);
  if (!s.ok) return { ok: false, err: s.err };
  const backX = (s.x - geo.originX) / geo.scaleX;
  const backY = (s.y - geo.originY) / geo.scaleY;
  const ex = Math.abs(backX - cssX), ey = Math.abs(backY - cssY);
  return { ok: ex < 2 && ey < 2, ex: +ex.toFixed(2), ey: +ey.toFixed(2) };
}

/** 校准是否还有效（窗口尺寸/视口变了就得重测） */
export function stillValid(geo, { hwnd, viewport } = {}, ttlMs = 120000) {
  if (!geo || !geo.ok) return false;
  if (Date.now() - geo.at > ttlMs) return false;
  if (hwnd && geo.hwnd !== hwnd) return false;
  if (viewport && (geo.viewport.w !== viewport.w || geo.viewport.h !== viewport.h)) return false;
  return true;
}
