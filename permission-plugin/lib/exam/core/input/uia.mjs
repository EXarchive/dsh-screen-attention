/**
 * core/input/uia.mjs — 后台点击（UI Automation）
 *
 * 为什么需要第三种输入后端：
 *   CDP 合成事件 → 页面可忽略、只在 CDP 可附着时可用
 *   SendInput    → 真实但**会移动用户鼠标 + 抢焦点**（用户当场就看到了指针在动，不合格）
 *   UIA Invoke   → 不动鼠标、不抢焦点，直接对控件发模式调用（Chromium 把页面元素
 *                  暴露成 ListItem/Button，名字就是可见文本）
 *
 * 两个实测前提（2026-11-24）：
 *   1 Chromium 的页面 UIA 树是**按需生成且会超时消失**的 → 启动需 `--force-renderer-accessibility`，
 *     且窗口要**被激活过一次**（暖机）树才完整；未暖机只有浏览器 UI 的 ~50 个节点、0 个 ListItem。
 *   2 窗口不能是 offscreen（放到 -32000 时 Chromium 不生成页面树）→ 放在屏幕内角落、不置顶、不激活。
 *
 * 判据：invoke 返回 used（SelectionItem/Invoke/Toggle）；是否真的写进去仍由 verifyPlan 回读决定。
 */
import { call as helperCall } from './helper.mjs';

const warmState = new Map(); // hwnd -> { warmedAt, nodes, listItems }

/** 读一次 UIA 树，统计页面元素（用于判断是否需要暖机） */
export async function snapshot(hwnd) {
  const d = await helperCall('uia', { hwnd }, { timeoutMs: 30000 }).catch(() => null);
  const items = (d && d.items) || [];
  return {
    ok: items.length > 0,
    nodes: items.length,
    listItems: items.filter((x) => x.role === 'ListItem').length,
    items,
  };
}

/**
 * 暖机：确保页面 UIA 树已生成。
 *
 * **默认不允许 focus**（用户要求：不得抢前台）。没有页面元素时返回 needs-warmup，
 * 由调用方决定是否在用户空闲时显式传 allowFocus:true 做一次暖机。
 */
export async function ensureWarm(hwnd, { force = false, settleMs = 900, allowFocus = false, userConsent = false } = {}) {
  if (!hwnd) return { ok: false, err: 'hwnd-required' };
  const cached = warmState.get(hwnd);
  if (!force && cached && Date.now() - cached.warmedAt < 120000) {
    return { ok: true, cached: true, nodes: cached.nodes, listItems: cached.listItems };
  }
  let snap = await snapshot(hwnd);
  if (snap.listItems > 0) {
    warmState.set(hwnd, { warmedAt: Date.now(), nodes: snap.nodes, listItems: snap.listItems });
    return { ok: true, cached: false, nodes: snap.nodes, listItems: snap.listItems, already: true };
  }
  if (!allowFocus) {
    // 不抢前台：直接如实报告需要暖机
    return {
      ok: false, err: 'needs-warmup', nodes: snap.nodes, listItems: snap.listItems,
      hint: 'Chromium 的页面 UIA 树需要一次激活才生成；用户在用前台时不做，等空闲再传 allowFocus:true',
    };
  }
  // 只有调用方明确允许，并且（用户已授权前台 或 系统判定安全）时才 focus
  const { canTouchForeground } = await import('./safety.mjs');
  const safe = await canTouchForeground({ targetHwnd: hwnd, force: userConsent === true });
  if (!safe.ok) return { ok: false, err: safe.reason, hint: safe.hint, nodes: snap.nodes, listItems: snap.listItems };
  await helperCall('focus', { hwnd }).catch(() => null);
  await new Promise((r) => setTimeout(r, settleMs));
  snap = await snapshot(hwnd);
  warmState.set(hwnd, { warmedAt: Date.now(), nodes: snap.nodes, listItems: snap.listItems });
  return { ok: snap.listItems > 0, cached: false, nodes: snap.nodes, listItems: snap.listItems, warmedByFocus: true };
}

/**
 * 按可见文本 invoke 一个元素。
 * @param opts.text      可见文本（如 "C、 遵守，奉行"，或片段 "遵守"）
 * @param opts.role      ControlType，默认 ListItem（Chromium 的选项）
 * @param opts.contains  true=包含匹配（默认，避开全角空格差异）
 * @param opts.index     同名多个时取第几个
 */
export async function invoke(hwnd, { text, role = 'ListItem', contains = true, index = 0 } = {}) {
  if (!hwnd) return { ok: false, err: 'hwnd-required' };
  if (!text) return { ok: false, err: 'text-required' };
  const warm = await ensureWarm(hwnd);
  if (!warm.ok) {
    return {
      ok: false, err: 'uia-tree-empty', warm,
      hint: '窗口可能 offscreen 或被遮挡；把它放到屏幕内（不必置顶），或先调用一次 focus 暖机',
    };
  }
  const r = await helperCall('uia_invoke', { hwnd, name: String(text), role, contains, index }, { timeoutMs: 30000 })
    .catch((e) => ({ ok: false, err: String(e.message || e) }));
  return {
    ok: !!r?.ok,
    via: 'uia',
    used: r?.used || null,
    text: r?.text || '',
    role: r?.role || '',
    matched: r?.matched ?? 0,
    rect: r?.rect || null,
    err: r?.ok ? null : (r?.error || r?.err || 'invoke-failed'),
    candidates: r?.candidates || [],
    warm,
  };
}

/** 清缓存（窗口重建/页面重载后调） */
export function invalidate(hwnd) {
  if (hwnd) warmState.delete(hwnd);
  else warmState.clear();
}
