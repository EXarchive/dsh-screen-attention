/**
 * lib/focus.mjs — 焦点流（AI ↔ 人 共享的"此刻关注哪里"）
 *
 * 联动的本质是**共享同一个焦点数据结构**，双向读写：
 *   AI → 人：AI 每次 view / see / locate / click，把"我在看/点哪里"写进来，
 *            浮窗据此画红框/注视点，面板据此显示轨迹（人能看到 AI 的注意力）
 *   人 → AI：用户拖框（saperm_region pick）写进来并标 source:'user'，
 *            AI 调 saperm_focus get 就能读到"用户刚指定了这块"
 *
 * 落在 out/status/focus.json（与状态面板同目录，面板直接读）。
 * 只写文件、不开端口、不抢前台。
 */
import { writeFileSync, readFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

export function createFocusStore({ dir, maxHistory = 40 } = {}) {
  const file = join(dir, 'focus.json');
  const mem = { current: null, history: [], updatedAt: null };
  let cacheMtime = 0;

  /**
   * 文件变了就重读。
   * 为什么必须有：焦点是**跨进程共享**的（人拖框在插件进程、面板/脚本另开一个实例也能改），
   * 只读一次的话另一边永远看不到（实测：把 ts 改老 61s，fromUserFresh 仍返回新鲜）。
   */
  function reloadIfChanged() {
    try {
      if (!existsSync(file)) { mem.current = null; mem.history = []; cacheMtime = 0; return; }
      const st = statSync(file);
      if (st.mtimeMs === cacheMtime) return;
      const j = JSON.parse(readFileSync(file, 'utf8'));
      mem.current = j.current || null;
      mem.history = Array.isArray(j.history) ? j.history.slice(0, maxHistory) : [];
      mem.updatedAt = j.updatedAt || null;
      cacheMtime = st.mtimeMs;
    } catch { }
  }

  reloadIfChanged();

  let lastOverlay = { sig: null, at: 0 };

  function persist() {
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(file, JSON.stringify(mem), 'utf8');
      // 记下自己的 mtime：避免刚写完下一次读又重读一遍（也避免自写自读的抖动）
      try { cacheMtime = statSync(file).mtimeMs; } catch { }
    } catch { }
  }

  const sigOf = (f) => !f ? '' : [
    f.source, f.kind,
    f.rect ? `${f.rect.x},${f.rect.y},${f.rect.w},${f.rect.h}` : '',
    f.point ? `${f.point.x},${f.point.y}` : '',
    f.label || '',
  ].filter(Boolean).join('|');

  /**
   * 记一条焦点。source: 'ai'（view/see/locate/click）| 'user'（拖框/指定）
   * kind: 'rect' | 'point'
   */
  function push({ source = 'ai', kind = 'rect', rect = null, point = null, label = null } = {}) {
    const item = { source, kind, rect, point, label, at: new Date().toISOString(), ts: Date.now() };
    mem.current = item;
    mem.history.unshift(item);
    if (mem.history.length > maxHistory) mem.history.length = maxHistory;
    mem.updatedAt = item.at;
    persist();
    return item;
  }

  /** 浮窗要不要真的重画：同一焦点 600ms 内不重复画（避免每次截图都闪） */
  function shouldPushOverlay(f, minGapMs = 600) {
    const sig = sigOf(f);
    const now = Date.now();
    if (sig === lastOverlay.sig && now - lastOverlay.at < minGapMs) return false;
    lastOverlay = { sig, at: now };
    return true;
  }

  function current() { reloadIfChanged(); return mem.current; }
  function history(n = 20) { reloadIfChanged(); return mem.history.slice(0, Math.max(1, Math.min(maxHistory, n))); }
  function clear() {
    mem.current = null;
    mem.history = [];
    mem.updatedAt = new Date().toISOString();
    persist();
  }
  /** 是否有人在"刚才"指定过焦点（默认 30s 内算新鲜） */
  function fromUserFresh(withinMs = 30000) {
    reloadIfChanged();
    const c = mem.current;
    if (!c || c.source !== 'user') return null;
    return (Date.now() - c.ts) <= withinMs ? c : null;
  }

  return { push, current, history, clear, shouldPushOverlay, fromUserFresh, file, _mem: mem };
}
