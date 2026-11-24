/**
 * core/input/native.mjs — 原生鼠标 / 键盘驱动
 *
 * 与 CDP 合成事件的区别（这是本次翻新的核心）：
 *   CDP Input.dispatchMouseEvent → 只进浏览器渲染进程，桌面软件完全无效，且绕开 OS 输入队列。
 *   SendInput（经 SaHelper）    → 真进 OS 输入队列，任何窗口/软件一致，无法在"事件来源"上被区分。
 *
 * 代价与对策：
 * - 必须吃**屏幕坐标** → 由 geometry.mjs 换算，算不准就拒点。
 * - 必须窗口在前台且可见 → 由 window.mjs 负责，注入前后恢复前台。
 * - 会抢用户焦点 → 每次注入前查 idle：用户在动（<minUserIdleMs）就返回 user-active 让位，不硬插。
 *
 * 铁律：所有动作都返回"做了什么 + 屏幕坐标"，是否算成功由调用方回读决定。
 */
import { call as helperCall, idleMs } from './helper.mjs';

const KEY_ALIASES = {
  ENTER: 'ENTER', RETURN: 'ENTER', TAB: 'TAB', ESC: 'ESC', SPACE: 'SPACE',
  UP: 'UP', DOWN: 'DOWN', LEFT: 'LEFT', RIGHT: 'RIGHT',
  BACKSPACE: 'BACKSPACE', DELETE: 'DELETE', HOME: 'HOME', END: 'END',
  PAGEUP: 'PAGEUP', PAGEDOWN: 'PAGEDOWN', CTRL: 'CTRL', SHIFT: 'SHIFT', ALT: 'ALT',
};

export function normKey(name) {
  const k = String(name || '').trim().toUpperCase();
  return KEY_ALIASES[k] || k;
}

/** 用户是否刚动过（返回 true 表示"正在用电脑"，原生注入应让位） */
export async function userActive(minIdleMs = 250) {
  const idle = await idleMs();
  if (idle < 0) return { known: false, active: false };
  return { known: true, active: idle < minIdleMs, idleMs: idle };
}

async function guard(opts = {}) {
  if (opts.force === true) return { ok: true, forced: true };
  const { canTouchForeground } = await import('./safety.mjs');
  const s = await canTouchForeground({
    targetHwnd: opts.targetHwnd || 0,
    minUserIdleMs: opts.minUserIdleMs ?? 1500,
  });
  if (!s.ok) {
    return {
      ok: false, err: s.reason,
      idleMs: s.idleMs, fg: s.fg || null,
      hint: s.hint || '原生注入会让真实鼠标/前台变化；用户在用时不执行。空闲重试或显式 force:true',
    };
  }
  return { ok: true, idleMs: s.idleMs, fg: s.fg || null };
}

/** 原生点击一个屏幕坐标（默认要求目标窗口在前台且用户空闲，否则拒绝） */
export async function click(x, y, { button = 'left', double = false, force = false, minUserIdleMs = 1500, holdMs = 0, targetHwnd = 0 } = {}) {
  const g = await guard({ force, minUserIdleMs, targetHwnd });
  if (!g.ok) return g;
  const sx = Math.round(x), sy = Math.round(y);
  try {
    if (holdMs > 0) {
      await helperCall('press', { x: sx, y: sy, button, holdMs }, { timeoutMs: 12000 });
    } else if (double) {
      await helperCall('doubleclick', { x: sx, y: sy }, { timeoutMs: 8000 });
    } else {
      await helperCall('click', { x: sx, y: sy, button }, { timeoutMs: 8000 });
    }
    return { ok: true, via: 'native', at: [sx, sy], button, double, holdMs };
  } catch (e) {
    return { ok: false, err: String(e.message || e), at: [sx, sy] };
  }
}

/** 原生键盘输入文本（Unicode 注入，不受输入法/布局影响） */
export async function type(text, { force = false, minUserIdleMs = 250 } = {}) {
  const g = await guard({ force, minUserIdleMs });
  if (!g.ok) return g;
  const s = String(text ?? '');
  try {
    await helperCall('type', { text: s }, { timeoutMs: Math.max(8000, s.length * 60) });
    return { ok: true, via: 'native', chars: s.length };
  } catch (e) { return { ok: false, err: String(e.message || e) }; }
}

/** 按一次键 */
export async function key(name, { force = false, minUserIdleMs = 250 } = {}) {
  const g = await guard({ force, minUserIdleMs });
  if (!g.ok) return g;
  const k = normKey(name);
  try {
    await helperCall('key', { name: k }, { timeoutMs: 6000 });
    return { ok: true, via: 'native', key: k };
  } catch (e) { return { ok: false, err: String(e.message || e), key: k }; }
}

/** 组合键，如 ['CTRL','A'] */
export async function hotkey(keys, { force = false, minUserIdleMs = 250 } = {}) {
  const g = await guard({ force, minUserIdleMs });
  if (!g.ok) return g;
  const list = (keys || []).map(normKey).filter(Boolean);
  if (!list.length) return { ok: false, err: 'empty-keys' };
  try {
    await helperCall('hotkey', { keys: list }, { timeoutMs: 6000 });
    return { ok: true, via: 'native', keys: list };
  } catch (e) { return { ok: false, err: String(e.message || e), keys: list }; }
}

/** 滚轮（正=上，负=下） */
export async function scroll(amount, { x, y, force = false, minUserIdleMs = 250 } = {}) {
  const g = await guard({ force, minUserIdleMs });
  if (!g.ok) return g;
  try {
    const p = { amount: Math.round(amount) };
    if (Number.isFinite(x) && Number.isFinite(y)) { p.x = Math.round(x); p.y = Math.round(y); }
    await helperCall('scroll', p, { timeoutMs: 6000 });
    return { ok: true, via: 'native', amount: p.amount };
  } catch (e) { return { ok: false, err: String(e.message || e) }; }
}

/**
 * 批量原生动作（一次 IPC 回合做完一串，治"一步一个来回"的智能体痛点）
 * steps: [{kind:'click',x,y} | {kind:'key',name} | {kind:'hotkey',keys} | {kind:'type',text}
 *         | {kind:'scroll',amount,x?,y?} | {kind:'wait',ms}]
 * 返回逐步结果；任一步失败即停（除非 continueOnError）。
 */
export async function sequence(steps, { force = false, minUserIdleMs = 250, continueOnError = false, dryRun = false } = {}) {
  const out = [];
  for (const st of (steps || [])) {
    const kind = String(st?.kind || '');
    if (dryRun && kind !== 'wait') { out.push({ kind, dryRun: true, step: st }); continue; }
    let r;
    if (kind === 'click') r = await click(st.x, st.y, { button: st.button, double: st.double, holdMs: st.holdMs, force, minUserIdleMs });
    else if (kind === 'key') r = await key(st.name, { force, minUserIdleMs });
    else if (kind === 'hotkey') r = await hotkey(st.keys, { force, minUserIdleMs });
    else if (kind === 'type') r = await type(st.text, { force, minUserIdleMs });
    else if (kind === 'scroll') r = await scroll(st.amount, { x: st.x, y: st.y, force, minUserIdleMs });
    else if (kind === 'wait') { await new Promise((res) => setTimeout(res, Math.max(0, Number(st.ms) || 0))); r = { ok: true, waited: st.ms }; }
    else r = { ok: false, err: 'unknown-step-kind:' + kind };
    out.push({ kind, ...r });
    if (!r.ok && !continueOnError) break;
  }
  return { ok: out.every((s) => s.ok !== false), steps: out.length, results: out };
}
