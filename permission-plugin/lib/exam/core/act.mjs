/**
 * core/act.mjs — 点击引擎：解决「点不准」
 *
 * 实战事故清单（逐条对应这里的防线）：
 *   ① 平滑滚动 → scrollIntoView 后立刻 getBoundingClientRect，拿到的是滚动途中的坐标 → 点空
 *   ② iframe 内坐标当主页面坐标用 → 差一个 iframe 偏移，必然点空
 *   ③ 元素被弹层/固定头遮挡 → 点到了别的东西
 *   ④ JS .click() 对某些框架无效 → 「脚本报成功，系统没反应」
 *   ⑤ 点了但没生效 → 不回读就当成功
 *
 * 所以一次点击是五步，任何一步不过就不点：
 *   1 滚动到视口（behavior:instant）
 *   2 等布局稳定（连续两次 rect 差 < 1px）
 *   3 rect 在视口内、宽高 > 0
 *   4 elementFromPoint 命中目标或其后代（防遮挡）
 *   5 真实 Input.dispatchMouseEvent 派发
 * 点完必须 verify() 回读系统真值，读不到就是没点成，重试或换路径。
 */
import { sleep } from './cdp.mjs';
import { fastVerify } from './verify.mjs';

const STABLE_TAG = 'data-exam-tap';

/** 列出某个 frame 里的 iframe 元素及其在该 frame 视口里的矩形 */
async function iframesIn(cdp, frameId) {
  const raw = await cdp.evaluateInFrame({ frameId }, `(() => {
    return JSON.stringify([...document.querySelectorAll('iframe')].map((f, i) => {
      const r = f.getBoundingClientRect();
      return { i, name: f.name || '', src: f.src || '', x: r.left, y: r.top, w: r.width, h: r.height };
    }));
  })()`, { timeoutMs: 6000 }).catch(() => null);
  if (!raw) return null;
  try { return typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { return null; }
}

/**
 * 求某个 frame 相对主文档视口的累计偏移。
 *
 * 为什么不能只用 src 匹配：超星的 iframe 是 JS 动态建的，src 属性常常是空或 about:blank，
 * 而 frame tree 里的 url 是实际加载地址——直接字符串比对会全部落空，
 * 落空后如果默认当成 0，就会「坐标差一个 iframe 偏移」，点必然空。
 *
 * 所以三重匹配：name（最稳）→ src 前缀 → 在父文档 childFrames 里的序号。
 * 三条都不中就返回 null，由调用方拒绝点击。
 */
export async function frameOffsetChain(cdp, frameId) {
  const tree = await cdp.send('Page.getFrameTree');
  const meta = new Map();
  const walk = (node, parentId, idx) => {
    const f = node.frame;
    meta.set(f.id, { parentId: parentId || null, index: idx, url: f.url || '', name: f.name || '' });
    (node.childFrames || []).forEach((c, i) => walk(c, f.id, i));
  };
  walk(tree.frameTree, null, 0);
  if (!meta.has(frameId)) return null;

  const chain = [];
  let cur = frameId;
  while (cur && meta.has(cur)) {
    chain.unshift({ frameId: cur, ...meta.get(cur) });
    cur = meta.get(cur).parentId;
  }

  let ox = 0, oy = 0;
  for (let i = 1; i < chain.length; i++) {
    const parent = chain[i - 1];
    const child = chain[i];
    const list = await iframesIn(cdp, parent.frameId);
    if (!list || !list.length) return null;
    let hit = null;
    if (child.name) hit = list.find(f => f.name === child.name) || null;
    if (!hit && child.url) {
      hit = list.find(f => f.src && f.src === child.url)
        || list.find(f => f.src && f.src !== 'about:blank' && child.url.startsWith(f.src))
        || list.find(f => f.src && f.src !== 'about:blank' && f.src.startsWith(child.url))
        || null;
    }
    if (!hit) hit = list.find(f => f.i === child.index) || null;
    if (!hit) return null;
    ox += hit.x; oy += hit.y;
  }
  return { x: ox, y: oy, chain: chain.map(c => ({ i: c.index, name: c.name, url: (c.url || '').slice(-50) })) };
}

/**
 * 在 frame 里把元素滚到视口中央并返回稳定 rect（frame 内坐标）
 * expr 必须返回 {ok, rect:{left,top,width,height}, label?} 或 {ok:false,err}
 */
export async function stableRect(cdp, frameId, expr, { tries = 8, gapMs = 120 } = {}) {
  let prev = null;
  for (let i = 0; i < tries; i++) {
    const raw = frameId
      ? await cdp.evaluateInFrame({ frameId }, expr)
      : await cdp.evaluate(expr);
    const r = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!r || !r.ok) return { ok: false, err: (r && r.err) || 'rect-failed', attempt: i + 1 };
    const rect = r.rect;
    if (!rect || !(rect.width > 0) || !(rect.height > 0)) return { ok: false, err: 'zero-size' };
    if (prev && Math.abs(prev.left - rect.left) < 1 && Math.abs(prev.top - rect.top) < 1
      && Math.abs(prev.width - rect.width) < 1 && Math.abs(prev.height - rect.height) < 1) {
      return { ok: true, rect, label: r.label || null, attempts: i + 1 };
    }
    prev = rect;
    await sleep(gapMs);
  }
  return { ok: false, err: 'rect-unstable', rect: prev };
}

/** 命中检测：给元素打临时标记，用 elementFromPoint 看真正坐在那个点上的是不是它 */
export async function hitTest(cdp, frameId, tapExpr, x, y) {
  const raw = frameId
    ? await cdp.evaluateInFrame({ frameId }, tapExpr)
    : await cdp.evaluate(tapExpr);
  const r = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return r;
}

export function markExpr(selectorExpr) {
  // selectorExpr 是一段能在页面里求值出元素的表达式
  return `(() => {
    const el = (${selectorExpr});
    if (!el) return JSON.stringify({ ok: false, err: 'element-not-found' });
    el.setAttribute('${STABLE_TAG}', '1');
    el.scrollIntoView({ block: 'center', behavior: 'instant', inline: 'nearest' });
    const r = el.getBoundingClientRect();
    return JSON.stringify({ ok: true, rect: { left: r.left, top: r.top, width: r.width, height: r.height }, label: (el.innerText || '').trim().slice(0, 40) });
  })()`;
}

/**
 * 遮挡检测（在主文档上执行，坐标 = 主文档坐标）
 *
 * frame 内的目标有特殊性：iframe 是整体渲染的，主文档 elementFromPoint 只会返回
 * 那个 iframe 元素本身，不可能是里面的 li。所以判据要分两种：
 *   - 主文档目标：命中点必须在目标（或其后代/祖先）上
 *   - frame 内目标：命中点必须是 iframe（否则就是被弹层/固定头盖住了）
 */
export function probeHitExpr(x, y, { expectIframe = false } = {}) {
  return `(() => {
    const hit = document.elementFromPoint(${Math.round(x)}, ${Math.round(y)});
    if (!hit) return JSON.stringify({ ok: false, err: 'nothing-at-point' });
    const info = {
      hitTag: hit.tagName, hitId: hit.id || null,
      hitText: (hit.innerText || '').trim().slice(0, 40),
      hitClass: String(hit.className || '').slice(0, 60),
    };
    if (${expectIframe ? 'true' : 'false'}) {
      const onIframe = hit.tagName === 'IFRAME' || !!hit.closest('iframe');
      return JSON.stringify({ ...info, ok: onIframe, err: onIframe ? null : 'occluded-by-other-layer' });
    }
    const target = document.querySelector('[${STABLE_TAG}="1"]');
    const onTarget = !!(target && (hit === target || target.contains(hit) || hit.contains(target) || hit.closest('[${STABLE_TAG}="1"]')));
    return JSON.stringify({ ...info, ok: onTarget, err: onTarget ? null : 'occluded-by-other-layer' });
  })()`;
}

export function clearMarkExpr() {
  return `(() => {
    for (const el of document.querySelectorAll('[${STABLE_TAG}]')) el.removeAttribute('${STABLE_TAG}');
    return JSON.stringify({ ok: true });
  })()`;
}

/**
 * 核心：点击一个经过校验的目标，然后回读确认。
 *
 * @param cdp
 * @param opts.frameId    目标所在 frame（null=主文档）
 * @param opts.target     能求出元素的表达式字符串，如 `document.querySelectorAll('.TiMu')[2].querySelectorAll('li')[1]`
 * @param opts.verify     async () => boolean   回读真值（必须自己实现，不许返回 true）
 * @param opts.verifyWaitMs  回读最长等待
 * @param opts.tries      整体重试次数
 * @param opts.label      报告用
 */
export async function clickVerified(cdp, {
  frameId = null, target, verify, verifyWaitMs = 1800, tries = 3, label = null, allowKeyboardFallback = null,
  nativeFallback = false, verifyPlan = null, uiaFallback = null, preferUia = false,
} = {}) {
  if (typeof verify !== 'function') throw new Error('clickVerified 必须提供 verify()，不许盲点');
  const trail = [];
  // 优先 UIA（后台、不动鼠标、不抢焦点）——真机验证过：Chromium 的选项能在 UIA 树里按文本命中
  if (preferUia && uiaFallback?.hwnd && uiaFallback?.text) {
    try {
      const { invoke } = await import('./input/uia.mjs');
      const ur = await invoke(uiaFallback.hwnd, {
        text: uiaFallback.text,
        role: uiaFallback.role || 'ListItem',
        contains: uiaFallback.contains !== false,
        index: uiaFallback.index || 0,
      });
      trail.push({ stage: 'uia-preferred', ok: ur.ok, used: ur.used, err: ur.err || null });
      if (ur.ok) {
        const verdict = await fastVerify({
          sampler: verifyPlan?.sampler || null,
          rules: verifyPlan?.rules || [],
          probes: [
            ...(verifyPlan?.probes || []),
            { name: 'verify', weight: 'strong', fn: async () => ((await verify()) ? true : null) },
          ],
          timeoutMs: verifyWaitMs, gapMs: 110,
        });
        if (verdict.ok) {
          return {
            ok: true, via: 'uia', used: ur.used, text: ur.text, trail, label,
            verify: { decidedBy: verdict.decidedBy, elapsedMs: verdict.elapsedMs, rounds: verdict.rounds, signals: verdict.signals },
          };
        }
        trail.push({ stage: 'uia-preferred-verify', err: verdict.reason, weakOnly: verdict.weakOnly, signals: verdict.signals });
      }
    } catch (e) {
      trail.push({ stage: 'uia-preferred-error', err: String(e.message || e) });
    }
  }
  for (let attempt = 1; attempt <= tries; attempt++) {
    const snap = await stableRect(cdp, frameId, markExpr(target), { tries: 8, gapMs: 120 });
    if (!snap.ok) {
      trail.push({ attempt, stage: 'rect', err: snap.err });
      await sleep(300);
      continue;
    }
    const rect = snap.rect;
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;

    // 判断是不是真的子 frame：根 frame 不需要偏移，命中检测也不能期望 iframe
    let isSubFrame = false;
    if (frameId) {
      const fs = await cdp.frames();
      const root = fs.find(f => !f.parentId);
      isSubFrame = !!root && frameId !== root.frameId;
    }

    // frame 偏移：只有真子 frame 才累加；根 frame 偏移为 0
    let offset = { x: 0, y: 0 };
    if (isSubFrame) {
      const off = await frameOffsetChain(cdp, frameId);
      if (!off) {
        trail.push({ attempt, stage: 'offset', err: 'frame-offset-unknown' });
        // 偏移算不出来就绝不点（宁可报错，也不拿错坐标点空）
        return { ok: false, reason: 'frame-offset-unknown', trail, label };
      }
      offset = off;
    }
    const ax = Math.round(cx + offset.x);
    const ay = Math.round(cy + offset.y);

    // 视口校验（主文档视口）
    const vp = await cdp.evaluate(`JSON.stringify({ w: innerWidth, h: innerHeight })`).then(JSON.parse).catch(() => null);
    if (vp && (ax < 0 || ay < 0 || ax > vp.w || ay > vp.h)) {
      trail.push({ attempt, stage: 'viewport', err: 'out-of-viewport', at: [ax, ay], vp });
      await sleep(200);
      continue;
    }

    // 遮挡校验：主文档坐标上做命中检测（子 frame 期望命中 iframe，根文档期望命中目标本身）
    const hit = await cdp.evaluate(probeHitExpr(ax, ay, { expectIframe: isSubFrame }))
      .then(j => JSON.parse(j)).catch(e => ({ ok: false, err: String(e.message || e) }));
    if (!hit.ok) {
      trail.push({ attempt, stage: 'hit-test', err: hit.err, hit: hit.hitText || hit.hitClass, at: [ax, ay] });
      await (frameId ? cdp.evaluateInFrame({ frameId }, clearMarkExpr()).catch(() => { }) : cdp.evaluate(clearMarkExpr()).catch(() => { }));
      await sleep(400);
      continue;
    }

    await cdp.mouseClick(ax, ay);
    await (frameId ? cdp.evaluateInFrame({ frameId }, clearMarkExpr()).catch(() => { }) : cdp.evaluate(clearMarkExpr()).catch(() => { }));
    trail.push({ attempt, stage: 'clicked', at: [ax, ay], label: snap.label });

    // 回读：多重快速验证（强信号=系统真值；弱信号只作诊断，不判成功）
    const verdict = await fastVerify({
      sampler: verifyPlan?.sampler || null,
      rules: verifyPlan?.rules || [],
      probes: [
        ...(verifyPlan?.probes || []),
        { name: 'verify', weight: 'strong', fn: async () => ((await verify()) ? true : null) },
      ],
      timeoutMs: verifyWaitMs,
      gapMs: 110,
    });
    if (verdict.ok) {
      return {
        ok: true, attempts: attempt, at: [ax, ay], trail, label,
        verify: { decidedBy: verdict.decidedBy, elapsedMs: verdict.elapsedMs, rounds: verdict.rounds, signals: verdict.signals },
      };
    }
    trail.push({ attempt, stage: 'verify', err: verdict.reason, weakOnly: verdict.weakOnly, signals: verdict.signals });

    // 第 2 次起，试键盘降级（焦点在题上按字母键），很多页面比点更稳
    if (allowKeyboardFallback && attempt === 2) {
      try {
        await allowKeyboardFallback();
        const t1 = Date.now();
        let kbOk = false;
        while (Date.now() - t1 < verifyWaitMs) {
          if (await verify()) { kbOk = true; break; }
          await sleep(150);
        }
        if (kbOk) return { ok: true, attempts: attempt, via: 'keyboard', trail, label };
      } catch (e) { trail.push({ attempt, stage: 'keyboard', err: String(e.message || e) }); }
    }
  }
  // CDP 合成事件全部失败 → 原生兜底（真 SendInput）。动态 import 避免与 input/index.mjs 循环。
  // 判据不变：ok 仍然只来自 verify()，注入成功不代表作答成功。
  // ① CDP 合成事件全败 → ② UIA 后台 Invoke（不动鼠标、不抢焦点）→ ③ 原生 SendInput（真鼠标，会抢焦点）
  if (uiaFallback?.hwnd && uiaFallback?.text) {
    try {
      const { invoke } = await import('./input/uia.mjs');
      const ur = await invoke(uiaFallback.hwnd, {
        text: uiaFallback.text,
        role: uiaFallback.role || 'ListItem',
        contains: uiaFallback.contains !== false,
        index: uiaFallback.index || 0,
      });
      trail.push({ stage: 'uia', ok: ur.ok, used: ur.used, err: ur.err || null });
      if (ur.ok) {
        const verdict = await fastVerify({
          sampler: verifyPlan?.sampler || null,
          rules: verifyPlan?.rules || [],
          probes: [
            ...(verifyPlan?.probes || []),
            { name: 'verify', weight: 'strong', fn: async () => ((await verify()) ? true : null) },
          ],
          timeoutMs: verifyWaitMs, gapMs: 110,
        });
        if (verdict.ok) {
          return {
            ok: true, via: 'uia', used: ur.used, text: ur.text, at: null, trail, label,
            verify: { decidedBy: verdict.decidedBy, elapsedMs: verdict.elapsedMs, rounds: verdict.rounds, signals: verdict.signals },
          };
        }
        trail.push({ attempt: 'uia', stage: 'verify', err: verdict.reason, weakOnly: verdict.weakOnly, signals: verdict.signals });
      }
    } catch (e) {
      trail.push({ stage: 'uia-error', err: String(e.message || e) });
    }
  }
  if (nativeFallback) {
    try {
      const { clickElementNative } = await import('./input/index.mjs');
      const nat = await clickElementNative(cdp, { target, frameId, verify, verifyWaitMs, label, tries: 1 });
      return { ...nat, fallback: { reason: 'all-attempts-failed', cdpTrail: trail.slice(-4) } };
    } catch (e) {
      trail.push({ stage: 'native-fallback', err: String(e.message || e) });
    }
  }
  return { ok: false, reason: 'all-attempts-failed', trail, label };
}
