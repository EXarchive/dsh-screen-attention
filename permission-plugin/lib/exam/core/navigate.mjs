/**
 * core/navigate.mjs — 按文本点导航，拿到 iframe 真实 src
 *
 * 为什么必须这么做（交接文档 §4.2 实测）：
 *   超星课程页的导航项 href 全是 `javascript:void(0)`，onclick 也是空的，
 *   事件绑在 JS 里；主文档 innerText 只有导航文字，内容 100% 在 iframe 里。
 *   iframe src 上的 `t=/enc=/stuenc=` 是**一次性签名**，必须从当前页现取，
 *   硬拼或复用上一轮的会得到「无权限的操作！」。
 *
 * 所以正确姿势只有一条：按文本点导航 → 读 iframe 的 src → 直接 nav 到它。
 *
 * 铁律：用 CDP 合成鼠标事件（不碰真实鼠标、不抢前台），绝不 SendInput。
 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 在页面里找"可点的、文本匹配"的导航项，返回中心坐标与标签 */
export function findNavExpr(text) {
  return `(() => {
    const want = ${JSON.stringify(String(text))};
    const norm = (s) => (s || '').replace(/\\s+/g, '');
    const cand = Array.from(document.querySelectorAll('a,li,span,div,button'))
      .filter((el) => {
        const t = norm(el.innerText || el.textContent || '');
        return t && (t === norm(want) || t.includes(norm(want)));
      })
      // 取最内层（文本最短的那个），避免点到包住整页的容器
      .sort((a, b) => (a.innerText || '').length - (b.innerText || '').length);
    const el = cand[0];
    if (!el) return JSON.stringify({ found: false, tried: cand.length });
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return JSON.stringify({ found: false, reason: 'zero-size' });
    return JSON.stringify({
      found: true, tag: el.tagName.toLowerCase(),
      text: (el.innerText || '').trim().slice(0, 30),
      x: r.left + r.width / 2, y: r.top + r.height / 2,
      href: el.getAttribute && el.getAttribute('href') || null,
    });
  })()`;
}

/** 页面里所有 iframe 的 src 与尺寸（src = DOM 解析后的绝对地址，rawSrc = 原始属性） */
const FRAMES_EXPR = `(() => {
  return JSON.stringify(Array.from(document.querySelectorAll('iframe')).map((f) => {
    const r = f.getBoundingClientRect();
    return {
      src: f.src || '',
      rawSrc: f.getAttribute('src') || '',
      id: f.id || '',
      w: Math.round(r.width), h: Math.round(r.height),
      visible: r.width > 40 && r.height > 40,
    };
  }));
})()`;

/** 点导航项（CDP 合成鼠标），失败再退一步用 el.click() */
export async function clickNavByText(cdp, text, { waitMs = 1200 } = {}) {
  const raw = await cdp.evaluate(findNavExpr(text));
  let info;
  try { info = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { info = { found: false, reason: 'parse' }; }
  if (!info || !info.found) return { ok: false, reason: 'nav-not-found', text, detail: info };

  const trail = [];
  // ① 真实鼠标事件（导航事件绑在 JS 上，合成 click 常常不触发）
  try {
    await cdp.mouseClick(info.x, info.y, { button: 'left', clickCount: 1 });
    trail.push({ via: 'mouse', at: [Math.round(info.x), Math.round(info.y)] });
  } catch (e) { trail.push({ via: 'mouse', err: String(e.message || e) }); }
  await sleep(waitMs);

  let frames = await readFrames(cdp);
  let changed = frames.some((f) => f.visible && f.src);
  // ② 兜底：直接 el.click()
  if (!changed) {
    await cdp.evaluate(`(() => {
      const want = ${JSON.stringify(String(text))};
      const norm = (s) => (s || '').replace(/\\s+/g, '');
      const el = Array.from(document.querySelectorAll('a,li,span,div,button'))
        .filter((e) => norm(e.innerText || e.textContent || '').includes(norm(want)))
        .sort((a, b) => (a.innerText || '').length - (b.innerText || '').length)[0];
      if (el) el.click();
      return el ? 'clicked' : 'not-found';
    })()`).catch(() => null);
    trail.push({ via: 'js-click' });
    await sleep(waitMs);
    frames = await readFrames(cdp);
    changed = frames.some((f) => f.visible && f.src);
  }

  return { ok: changed, text, label: info.text, href: info.href, frames, trail, reason: changed ? null : 'no-iframe-after-click' };
}

export async function readFrames(cdp) {
  const raw = await cdp.evaluate(FRAMES_EXPR).catch(() => '[]');
  try { return typeof raw === 'string' ? JSON.parse(raw) : (raw || []); } catch { return []; }
}

/**
 * 进到某个视图：点导航 → 取内容 iframe 的 src → 直接 nav。
 * @returns {ok, view, src, url, frames}
 */
export async function gotoView(cdp, view, { waitMs = 1200, requireSrc = true } = {}) {
  const before = await cdp.url();
  const click = await clickNavByText(cdp, view, { waitMs });
  if (!click.ok) {
    return { ok: false, view, stage: 'click', reason: click.reason, trail: click.trail, frames: click.frames || [] };
  }
  // 挑面积最大且带 src 的 iframe（内容区），排除导航里的小图标 iframe
  const cands = (click.frames || []).filter((f) => f.visible && f.src).sort((a, b) => (b.w * b.h) - (a.w * a.h));
  const best = cands[0];
  if (!best) {
    return { ok: false, view, stage: 'pick-frame', reason: requireSrc ? 'no-content-iframe' : 'no-frame', frames: click.frames };
  }
  // CDP 的 Page.navigate 只吃绝对 URL；iframe.src property 通常已是绝对地址，
  // 但个别情况下（about:blank 继承、srcdoc）还要按当前页解析一次
  let target = best.src;
  try { target = new URL(best.src, before).toString(); } catch { }
  if (!/^(https?|file):/i.test(target)) {
    return { ok: false, view, stage: 'resolve-src', reason: 'unresolvable-src', src: best.src, rawSrc: best.rawSrc, from: before };
  }
  await cdp.nav(target, { waitMs: 700 });
  return { ok: true, view, src: target, rawSrc: best.rawSrc, url: await cdp.url(), from: before, frames: click.frames, trail: click.trail };
}
