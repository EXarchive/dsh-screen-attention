/**
 * lib/act.mjs — 目标级动作（不写脚本也能操作）
 *
 * 要解决的问题（用户一句话点破）：**脚本是静态假设，画面是动态现实**。
 *   脚本里写死"点 (734,143)"，分辨率一变、窗口一挪、页面一滚动就废；
 *   AI 于是每次都要重写一个脚本 —— 这恰恰是插件最该消灭的成本。
 *
 * 所以这里把"脚本里那套逻辑"搬进工具：
 *   意图（点「提交」）→ 多路定位 → 动作 → 验证 → 记住哪路有效 → 下次优先
 *
 * 策略链（先便宜且不打扰，再退到会动鼠标的）：
 *   S1 uia      按名字 + 控件角色调 UIA（不动鼠标、不抢前台）
 *   S2 ocr      文字定位 → 真实点击（动鼠标；需前台/可见）
 *   S3 anchor   上次成功的策略优先（记策略偏好，**不记坐标**，坐标一定会失效）
 *
 * 验证分级（不把"有反应"说成"成功"）：
 *   expect.*  强证据 —— 文本出现/消失，自己判断的业务真值
 *   uia-state 强证据 —— invoke 后读控件状态（CheckBox/Radio 的选中态）
 *   visual    弱证据 —— 前后小截图不同（只证明"界面动了"，返回里明确标注 weak）
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const ACTIONABLE_ROLES = /^(Button|CheckBox|RadioButton|ListItem|Hyperlink|MenuItem|TabItem|TreeItem|SplitButton)$/i;
// 同名多个候选时按"能不能真的被调用"排序：
// 实战：画图的「椭圆」同时有 ListItem（容器）和 Button（真按钮），
// 选 ListItem 会退化到 Focus（不选中工具），必须优先 Button。
const ROLE_RANK = { Button: 0, SplitButton: 0, CheckBox: 1, RadioButton: 1, MenuItem: 2, TabItem: 2, Hyperlink: 3, ListItem: 4, TreeItem: 4 };
const roleRank = (r) => (ROLE_RANK[String(r)] ?? 9);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function createAct({ helperCall, dir }) {
  const anchorFile = join(dir, 'anchors.json');

  const readAnchors = () => { try { return JSON.parse(readFileSync(anchorFile, 'utf8')); } catch { return {}; } };
  const writeAnchors = (o) => { try { mkdirSync(dir, { recursive: true }); writeFileSync(anchorFile, JSON.stringify(o, null, 2), 'utf8'); } catch { } };

  const anchorKey = (scope, target) => `${scope || 'any'}|${String(target).toLowerCase()}`;
  function preferStrategy(scope, target) {
    const a = readAnchors()[anchorKey(scope, target)];
    return a && a.hits > 0 ? a.strategy : null;
  }
  function rememberStrategy(scope, target, strategy) {
    const all = readAnchors();
    const k = anchorKey(scope, target);
    const prev = all[k] || { hits: 0, strategy: null };
    all[k] = { strategy, hits: (prev.hits || 0) + 1, lastAt: new Date().toISOString() };
    writeAnchors(all);
  }

  /**
   * 找目标窗口：给了 windowTitle 就按标题子串找，否则用前台窗口。
   *
   * 关键：**同标题可能有多个窗口**（实战：同一个面板页开了两个 Edge 实例，
   * 一个在 x=-32768 的屏幕外）。选错就会拿到屏幕外的元素坐标、OCR 也抓不到。
   * 排序：在屏幕内优先 → 前台优先 → 面积大优先。
   */
  async function pickWindow(windowTitle) {
    if (!windowTitle) return { hwnd: 0, title: '(前台窗口)', available: [] };
    const w = await helperCall('windows', {});
    const all = (w && w.windows) || [];
    const onScreen = (x) => Number(x) > -1000;
    const cands = all
      .filter((x) => String(x.title || '').includes(windowTitle))
      .sort((a, b) => (onScreen(b.x) - onScreen(a.x)) || (Number(!!b.fg) - Number(!!a.fg)) || (b.w * b.h - a.w * a.h));
    const hit = cands[0];
    const available = all.map((x) => String(x.title || '').trim()).filter(Boolean).slice(0, 10);
    return hit
      ? { hwnd: hit.hwnd, title: String(hit.title).slice(0, 60), available, offscreen: !onScreen(hit.x), sameTitleCount: cands.length }
      : { hwnd: 0, title: null, available, seen: all.length };
  }

  /**
   * 取一个窗口的可操作元素，必要时**暖机**。
   *
   * 实测（2026-11-26）：Chromium 页面的 UIA 树是懒生成的 —— 窗口没被激活过时，
   * 只返回浏览器 UI 的 41 个节点、0 个 checkbox；focus 一次后再读，
   * 变成 175 个节点、12 个 checkbox 且都带 accessible name。
   * 所以"找不到元素"经常不是名字写错，是树还没建。
   */
  async function ensureActionable(hwnd, { allowWarmup = true } = {}) {
    const read = async () => {
      const u = await helperCall('uia', hwnd ? { hwnd } : {}, 20000);
      const items = ((u && u.items) || []).filter((x) => x && x.role !== 'debug');
      const actionable = items.filter((x) => ACTIONABLE_ROLES.test(String(x.role || '')));
      return { items, actionable };
    };
    let r = await read();
    if (r.actionable.length >= 3 || !allowWarmup || !hwnd) return { ...r, warmed: false, cold: r.actionable.length < 3 };

    // 树没建起来：激活一次窗口再读（会短暂抢前台，如实记录在返回里）
    await helperCall('focus', { hwnd }, 10000).catch(() => null);
    await sleep(1700);
    r = await read();
    return { ...r, warmed: true, cold: false };
  }

  /**
   * 在窗口里解析「目标文本 → 可操作元素」，两种路径：
   *   ① 直接命中：可操作元素自己的 name 就匹配（最理想）
   *   ② 标签旁路：命中的是 Text（label），就去同一行找最近的可操作控件
   *      —— Chromium 里 <input type=checkbox> 的 name 常常是空的，
   *         label 是兄弟节点的独立 Text，只按 name 永远找不到（实测）
   *      这条路径用 role + index 调（helper 已支持 name 为空时按类型序号取）
   */
  async function resolveTargets(hwnd, target, { allowWarmup = true } = {}) {
    const got = await ensureActionable(hwnd, { allowWarmup });
    const items = got.items;
    const actionable = got.actionable;
    const want = String(target).trim();
    const out = [];

    for (const it of actionable) {
      if (String(it.text || '').includes(want)) {
        out.push({ ...it, hwnd, warmed: got.warmed, invoke: { name: String(it.text).trim(), role: it.role, contains: false } });
      }
    }
    if (out.length) return out.sort((a, b) => roleRank(a.role) - roleRank(b.role));

    const labels = items.filter((x) => String(x.text || '').includes(want) && !ACTIONABLE_ROLES.test(String(x.role || '')));
    for (const lb of labels) {
      const lbMid = lb.rect.y + lb.rect.h / 2;
      const sameRow = actionable
        .map((a) => ({ a, dy: Math.abs(a.rect.y + a.rect.h / 2 - lbMid), dx: Math.abs(a.rect.x - (lb.rect.x + lb.rect.w)) }))
        .filter((x) => x.dy < 16)
        .sort((p, q) => p.dx - q.dx);
      const near = sameRow[0];
      if (near && near.dx < 340) {
        const sameRole = actionable.filter((a) => a.role === near.a.role);
        const idx = sameRole.indexOf(near.a);
        out.push({
          ...near.a,
          hwnd,
          warmed: got.warmed,
          viaLabel: String(lb.text).slice(0, 24),
          invoke: { name: '', role: near.a.role, index: Math.max(0, idx), contains: false },
        });
      }
    }
    return out;
  }

  /**
   * S1：UIA 候选（只要可操作角色）
   *
   * 关键：**跨窗口找**。菜单 flyout、下拉、弹层、UWP 的子窗口常常是**独立顶层窗口**，
   * 只查指定 hwnd 会漏（实战：Win11 记事本点「文件」后，菜单项在另一个窗口里）。
   * 顺序：目标窗口优先 → 其余可见窗口（面积过滤，避免小托盘窗）。
   */
  async function uiaCandidates(hwnd, target) {
    const want = String(target).trim();
    const match = (items) => {
      const exact = items.filter((it) => String(it.text).trim() === want);
      const partial = items.filter((it) => String(it.text).includes(want));
      return (exact.length ? exact : partial).sort((a, b) => String(a.text).length - String(b.text).length);
    };

    const scopes = [];
    if (hwnd) scopes.push({ hwnd, title: '(指定窗口)' });
    let others = [];
    try {
      const w = await helperCall('windows', {});
      // 跨窗口兜底最多扫 4 个：每个窗口的 UIA DFS 要 0.5~3s，
      // 全扫 11 个就是 9 秒（实测），而菜单/弹层几乎总在最近激活的窗口里。
      others = ((w && w.windows) || [])
        .filter((x) => x.hwnd !== hwnd && !x.min && x.w >= 60 && x.h >= 40)
        .sort((a, b) => (Number(!!b.fg) - Number(!!a.fg)) || (b.w * b.h - a.w * a.h))
        .slice(0, 4)
        .map((x) => ({ hwnd: x.hwnd, title: String(x.title || '').slice(0, 40) }));
    } catch { }

    for (const s of scopes.concat(others)) {
      try {
        const u = await helperCall('uia', { hwnd: s.hwnd }, 15000);
        const items = ((u && u.items) || []).filter((it) => it && it.text && ACTIONABLE_ROLES.test(String(it.role || '')));
        const hit = match(items);
        if (hit.length) return hit.map((it) => ({ ...it, hwnd: s.hwnd, windowTitle: s.title }));
        // 指定窗口里没找到就继续往外找；找到了就停（省时间）
      } catch { }
    }
    return [];
  }

  /** S2：OCR 候选 */
  async function ocrCandidates(target, region = null) {
    const req = region ? { x: region.x, y: region.y, w: region.w, h: region.h, scale: 1 } : { scale: 1 };
    const o = await helperCall('ocr', req, 30000);
    const want = String(target).trim();
    return ((o && o.items) || [])
      .filter((it) => it && it.text && String(it.text).includes(want))
      .map((it) => ({ text: it.text, x: it.rect.x, y: it.rect.y, w: it.rect.w, h: it.rect.h, source: 'ocr' }));
  }

  /** 小截图（用于弱证据：前后是否有变化） */
  async function snap(region) {
    try {
      const r = await helperCall('screenshot', region ? { x: region.x, y: region.y, w: region.w, h: region.h, maxW: 320 } : { maxW: 320 }, 20000);
      return (r && r.jpegB64) || null;
    } catch { return null; }
  }

  /** 强证据：expect 描述的业务真值 */
  async function verifyExpect(expect) {
    if (!expect) return null;
    const t = String(expect.textAppears || expect.textGone || '');
    if (!t) return null;
    const o = await helperCall('ocr', { scale: 1 }, 30000);
    const found = ((o && o.items) || []).some((it) => String(it.text || '').includes(t));
    if (expect.textAppears) return { verifiedBy: 'expect:textAppears', ok: found, detail: `${t} ${found ? '已出现' : '未出现'}` };
    if (expect.textGone) return { verifiedBy: 'expect:textGone', ok: !found, detail: `${t} ${found ? '仍在' : '已消失'}` };
    return null;
  }

  /**
   * 执行一个目标级动作。
   * @param opts.target      可见文本（按钮/选项/链接名）
   * @param opts.action      'click'（默认，UIA 优先，退化为真实点击）
   * @param opts.windowTitle 目标窗口标题子串（省略=前台窗口）
   * @param opts.expect      { textAppears?: '成功', textGone?: '提交' } —— 强证据
   * @param opts.dryRun      true=只定位不动作（返回候选与将用的策略）
   */
  async function act({ target, action = 'click', windowTitle = null, expect = null, dryRun = false, region = null } = {}) {
    const t0 = Date.now();
    if (!target) return { ok: false, error: 'target-required', hint: '传可见文本，如 target:"提交"' };
    const attempts = [];

    const win = await pickWindow(windowTitle);
    if (windowTitle && !win.hwnd) {
      return {
        ok: false, error: 'window-not-found', windowTitle,
        availableWindows: win.available || [],
        seen: win.seen || 0,
        hint: win.seen ? '窗口标题没匹配上：从 availableWindows 里挑一个子串再试' : 'helper 没看到任何窗口（helper 可能刚重启，稍后重试）',
      };
    }

    const order = [];
    const preferred = preferStrategy(windowTitle, target);
    if (preferred) order.push(preferred);
    if (!order.includes('uia')) order.push('uia');
    if (!order.includes('ocr')) order.push('ocr');

    for (const strategy of order) {
      const ts = Date.now();
      try {
        if (strategy === 'uia') {
          const cands = await resolveTargets(win.hwnd, target);
          if (!cands.length) { attempts.push({ strategy, ok: false, ms: Date.now() - ts, why: 'uia-no-candidate' }); continue; }
          const pick = cands[0];
          if (dryRun) {
            return {
              ok: true, dryRun: true, strategy, target: pick.text || pick.viaLabel || '', role: pick.role,
              viaLabel: pick.viaLabel || null, window: win.title, windowOffscreen: !!win.offscreen,
              at: { x: pick.rect.x, y: pick.rect.y, w: pick.rect.w, h: pick.rect.h },
              invoke: pick.invoke,
              candidates: cands.slice(0, 5).map((c) => `${c.role}:${String(c.text || c.viaLabel || '').slice(0, 20)}`),
              attempts,
            };
          }
          const before = await snap(pick.rect).catch(() => null);
          // name 为空时按 role + index 调（label 旁路），否则按 name 调
          const inv = await helperCall('uia_invoke', { hwnd: pick.hwnd || win.hwnd, ...pick.invoke }, 30000);
          if (!inv || !inv.ok) { attempts.push({ strategy, ok: false, ms: Date.now() - ts, why: 'uia-invoke-failed:' + (inv && (inv.error || inv.err)), viaLabel: pick.viaLabel || null }); continue; }
          await sleep(350);
          // 验证：先看业务真值，再看画面变化（弱）
          const strong = await verifyExpect(expect);
          const after = await snap(pick.rect).catch(() => null);
          const visualChanged = !!(before && after && before !== after);
          const verifiedBy = strong ? strong.verifiedBy : (visualChanged ? 'visual-change(weak)' : 'none');
          const okAct = strong ? strong.ok : (expect ? false : visualChanged);
          attempts.push({ strategy, ok: okAct, ms: Date.now() - ts, used: inv.used, verifiedBy, window: win.title, viaLabel: pick.viaLabel || null });
          if (okAct) {
            rememberStrategy(windowTitle, target, 'uia');
            return {
              ok: true, strategy: 'uia', target: pick.text || pick.viaLabel || '', role: pick.role, used: inv.used,
              viaLabel: pick.viaLabel || null, window: win.title, verifiedBy, weak: verifiedBy.includes('weak'),
              at: { x: pick.rect.x, y: pick.rect.y, w: pick.rect.w, h: pick.rect.h }, attempts, ms: Date.now() - t0,
            };
          }
          continue;
        }

        if (strategy === 'ocr') {
          const cands = await ocrCandidates(target, region);
          if (!cands.length) { attempts.push({ strategy, ok: false, ms: Date.now() - ts, why: 'ocr-no-candidate' }); continue; }
          const pick = cands[0];
          const cx = Math.round(pick.x + pick.w / 2), cy = Math.round(pick.y + pick.h / 2);
          if (dryRun) {
            return { ok: true, dryRun: true, strategy, target: pick.text, at: { x: pick.x, y: pick.y, w: pick.w, h: pick.h }, clickAt: { x: cx, y: cy }, candidates: cands.slice(0, 5).map((c) => c.text), attempts };
          }
          const before = await snap({ x: pick.x, y: pick.y, w: pick.w, h: pick.h }).catch(() => null);
          const clk = await helperCall('click', { x: cx, y: cy }, 20000);
          await sleep(400);
          const strong = await verifyExpect(expect);
          const after = await snap({ x: pick.x, y: pick.y, w: pick.w, h: pick.h }).catch(() => null);
          const visualChanged = !!(before && after && before !== after);
          const verifiedBy = strong ? strong.verifiedBy : (visualChanged ? 'visual-change(weak)' : 'none');
          const okAct = strong ? strong.ok : (expect ? false : visualChangesSafe(clk, visualChanged));
          attempts.push({ strategy, ok: okAct, ms: Date.now() - ts, verifiedBy });
          if (okAct) {
            rememberStrategy(windowTitle, target, 'ocr');
            return { ok: true, strategy: 'ocr', target: pick.text, clickAt: { x: cx, y: cy }, verifiedBy, weak: verifiedBy.includes('weak'), attempts, ms: Date.now() - t0 };
          }
          continue;
        }
      } catch (e) {
        attempts.push({ strategy, ok: false, ms: Date.now() - ts, why: 'throw:' + String((e && e.message) || e).slice(0, 80) });
      }
    }

    return {
      ok: false, target, windowTitle,
      attempts,
      error: 'not-activated',
      hint: attempts.some((a) => /no-candidate/.test(a.why || ''))
        ? '两路都找不到这个名字：确认它在屏幕上可见（不要被遮挡）、或被 UIA 暴露（可用 saperm_locate 看 OCR 命中）'
        : '找到了但验证没过：加 expect（如 {textGone:"提交"}）告诉工具「成功的判据」',
      ms: Date.now() - t0,
    };
  }

  // ocr 路径点完后只要 helper 没报错且画面有变化，就算弱成功；没有 expect 时不强判失败
  function visualChangesSafe(clk, visualChanged) {
    if (clk && clk.ok === false) return false;
    return visualChanged;
  }

  return { act, preferStrategy, rememberStrategy, anchorFile };
}
