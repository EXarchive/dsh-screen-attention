/**
 * core/input/safety.mjs — 前台保护（硬约束）
 *
 * 用户明确要求：他在用电脑时，任何注入都**不得抢前台、不得移动鼠标**。
 * 因此所有"会改变用户可见状态"的动作（focus / topmost / SendInput 点击 / UIA 暖机）
 * 必须先过这里：
 *   - 前台不是我们的目标窗口 → 视为"用户正在用"，一律拒绝（除非显式 force）
 *   - 用户最近有输入（idle 小）→ 一律拒绝
 *
 * 判据来源是系统真值（GetForegroundWindow / GetLastInputInfo），不是我们自己的记账。
 */
import { call as helperCall, idleMs } from './helper.mjs';

/** 当前前台窗口 hwnd（0 表示拿不到） */
export async function foreground() {
  try {
    const d = await helperCall('windows', {}, { timeoutMs: 6000 });
    const list = (d && d.windows) || [];
    const fg = list.find((w) => w.fg);
    return fg ? { hwnd: fg.hwnd, title: String(fg.title || '').slice(0, 60) } : { hwnd: 0, title: '' };
  } catch { return { hwnd: 0, title: '' }; }
}

/**
 * 能否安全地"碰前台"。
 * @param opts.targetHwnd  我们的目标窗口（若已在前台则允许操作它）
 * @param opts.minUserIdleMs 用户空闲阈值（默认 1500ms：刚动过就不许抢）
 * @param opts.force       调用方显式覆盖（只有用户当面同意时才该用）
 */
export async function canTouchForeground({ targetHwnd = 0, minUserIdleMs = 1500, force = false } = {}) {
  if (force) return { ok: true, forced: true };
  const idle = await idleMs();
  if (idle >= 0 && idle < minUserIdleMs) {
    return { ok: false, reason: 'user-active', idleMs: idle, hint: '用户最近 ' + idle + 'ms 内有输入，禁止抢前台' };
  }
  const fg = await foreground();
  if (targetHwnd && fg.hwnd && fg.hwnd !== targetHwnd) {
    return { ok: false, reason: 'foreground-busy', fg, targetHwnd, hint: '前台是别的窗口（用户正在用 ' + fg.title + '），禁止抢' };
  }
  return { ok: true, idleMs: idle, fg };
}

/** 断言版本：不满足就抛，供内部路径使用 */
export async function assertSafe(opts) {
  const r = await canTouchForeground(opts);
  if (!r.ok) {
    const e = new Error(r.reason + (r.hint ? ': ' + r.hint : ''));
    e.safety = r;
    throw e;
  }
  return r;
}
