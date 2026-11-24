/**
 * core/input/window.mjs — 让目标窗口"能被原生点到"
 *
 * 原生注入只认屏幕坐标，所以窗口必须在可见区域里（隔离浏览器默认在 -32000,-32000，
 * 那是为了不抢用户视线）。这里的职责：
 *   1 记忆原位置 → 移到屏幕上不影响用户的小区域（默认右上角内侧）
 *   2 找到自己的 hwnd（按刚设置的位置匹配，不按标题猜——用户自己也开着 Edge）
 *   3 临时置顶（前台锁下 SetForegroundWindow 常常失败，TopMost 更可靠）
 *   4 收尾时把窗口和置顶状态都还原
 *
 * 铁律：只碰自己这个 target 的窗口；绝不 taskkill 浏览器进程。
 */
import { call as helperCall } from './helper.mjs';
import { findWindowNear } from './geometry.mjs';

const geoCache = new Map();
const boundsMemory = new Map();

/** 拿 windowId + 当前 bounds（CDP） */
export async function windowOfTarget(cdp, targetId) {
  const r = await cdp.send('Browser.getWindowForTarget', targetId ? { targetId } : {});
  const windowId = r?.windowId;
  const bounds = await cdp.send('Browser.getWindowBounds', { windowId }).then((x) => x?.bounds).catch(() => null);
  return { windowId, bounds };
}

/** 把窗口挪到屏幕内指定位置（同时记下原位置，收尾可还原） */
export async function place({ cdp, targetId, left = 60, top = 60, width = 1500, height = 1000 } = {}) {
  const { windowId, bounds } = await windowOfTarget(cdp, targetId);
  if (!windowId) return { ok: false, err: 'window-id-unavailable' };
  if (!boundsMemory.has(windowId)) {
    // bounds 可能取不到（窗口在 -21845 哨兵位置时 CDP 会报错）；那就记"原本在屏幕外"
    const wasOffscreen = !bounds || Number(bounds.left) < -1000 || Number(bounds.top) < -1000;
    boundsMemory.set(windowId, { bounds: bounds || null, wasOffscreen });
  }
  await cdp.send('Browser.setWindowBounds', {
    windowId,
    bounds: { left, top, width, height, windowState: 'normal' },
  });
  await new Promise((r) => setTimeout(r, 350));
  return { ok: true, windowId, placed: { left, top, width, height }, before: bounds };
}

/** 还原窗口位置（原本在屏幕外就放回屏幕外，不打扰用户视线） */
export async function restore({ cdp } = {}) {
  const done = [];
  for (const [windowId, mem] of boundsMemory) {
    try {
      if (mem?.bounds) {
        await cdp.send('Browser.setWindowBounds', { windowId, bounds: mem.bounds });
        done.push({ windowId, mode: 'bounds', bounds: mem.bounds });
      } else {
        // 原位置取不到 → 放回屏幕外（隔离浏览器的常规姿态）
        await cdp.send('Browser.setWindowBounds', { windowId, bounds: { left: -32000, top: -32000, width: 1500, height: 1000, windowState: 'normal' } });
        done.push({ windowId, mode: 'offscreen' });
      }
    } catch { }
  }
  boundsMemory.clear();
  return { ok: true, restored: done };
}

/** 找到自己窗口的 hwnd（按落点匹配），并缓存 */
export async function locateHwnd({ targetId, left, top, titleHint = '' } = {}) {
  const key = String(targetId || 'default');
  if (geoCache.has(key)) return geoCache.get(key);
  const w = await findWindowNear({ x: left, y: top, titleHint });
  if (w) geoCache.set(key, w);
  return w;
}

/** 临时置顶 / 复原（会改变前台层级 → 先过前台保护） */
export async function topmost(hwnd, on = true, { force = false } = {}) {
  if (on) {
    const { canTouchForeground } = await import('./safety.mjs');
    const safe = await canTouchForeground({ targetHwnd: hwnd, minUserIdleMs: 1500, force });
    if (!safe.ok) return { ok: false, err: safe.reason, hint: safe.hint || '用户在用前台，拒绝置顶' };
  }
  try {
    await helperCall('topmost', { hwnd, on }, { timeoutMs: 6000 });
    return { ok: true, hwnd, on };
  } catch (e) { return { ok: false, err: String(e.message || e) }; }
}

/** 清缓存（窗口被挪动/重建后必须调） */
export function invalidate(targetId) {
  if (targetId) geoCache.delete(String(targetId));
  else geoCache.clear();
}
