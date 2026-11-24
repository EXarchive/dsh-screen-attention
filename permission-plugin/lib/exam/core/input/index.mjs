/**
 * core/input/index.mjs — 统一输入层（智能体的唯一入口）
 *
 * 后端选择（第一性原理：能用不打扰的就别用打扰的）：
 *   cdp    → 默认。合成事件、窗口可在屏幕外、不抢焦点、可精确校验。绝大多数网页用它。
 *   native → 兜底 / 桌面。真 SendInput，要求窗口在屏幕内 + 用户不在动。
 *
 * 统一语义（无论哪个后端）：
 *   1 先算坐标并校验（算不准就拒）
 *   2 注入
 *   3 **回读**（ok 只来自 verify，不来自"我点了"）
 *   4 失败带可行动原因（out-of-viewport / scale-mismatch / user-active / readback-failed）
 *
 * 智能体痛点对策：一次调用连通两个后端、dry-run、漂移保护、审计记录。
 */
import { markExpr, clearMarkExpr, stableRect, frameOffsetChain, probeHitExpr, clickVerified, } from '../act.mjs';
import { sleep } from '../cdp.mjs';
import * as native from './native.mjs';
import * as geometry from './geometry.mjs';
import * as win from './window.mjs';
import { fastVerify } from '../verify.mjs';

export { native, geometry, win };
export { clickVerified } from '../act.mjs';

/** 审计：每次输入落一条（复盘"到底点了哪里"用；不写盘，交给调用方决定） */
function audit(entry) { return { t: new Date().toISOString(), ...entry }; }

const GEO = new Map(); // targetId -> { geo, hwnd, left, top }
const PLACE = { left: 60, top: 60, width: 1500, height: 1000 };

/** 准备原生坐标系：窗口移入屏幕 → 定位 hwnd → 测换算比例（结果缓存） */
export async function prepare(cdp, { targetId = null, force = false } = {}) {
  const key = String(targetId || 'default');
  if (!force && GEO.has(key)) return GEO.get(key);
  const placed = await win.place({ cdp, targetId, ...PLACE });
  if (!placed.ok) return { ok: false, stage: 'place', err: placed.err };
  win.invalidate(targetId);
  const w = await win.locateHwnd({ targetId, left: PLACE.left, top: PLACE.top });
  if (!w) return { ok: false, stage: 'locate', err: 'own-window-not-found', placed };
  // 校准前必须置顶：否则 helper.move 的鼠标事件会落到用户前台窗口上，页面收不到 mousemove
  await win.topmost(w.hwnd, true);
  const geo = await geometry.calibrate(cdp, w.hwnd);
  await win.topmost(w.hwnd, false);
  if (!geo.ok) {
    const hint = geo.err === 'probe-no-mousemove'
      ? '校准没收到 mousemove：窗口被遮挡或用户正在用鼠标；重试或传 force'
      : null;
    return { ok: false, stage: 'calibrate', err: geo.err, hint, detail: geo, hwnd: w.hwnd };
  }
  const out = { ok: true, hwnd: w.hwnd, geo, title: w.title, placed };
  GEO.set(key, out);
  return out;
}

/** 收尾：还原窗口位置 */
export async function teardown(cdp, { targetId = null } = {}) {
  GEO.delete(String(targetId || 'default'));
  return await win.restore({ cdp });
}

/**
 * 点一个元素：先算出它在**屏幕**上的位置，再用原生注入，最后回读。
 * @param {object} opts
 *  - target        求值出元素的表达式（同 act.markExpr）
 *  - frameId       目标所在 frame（null=主文档）
 *  - verify        async () => boolean，回读真值（必须）
 *  - preferNative  是否直接用原生（默认 true：本函数就是原生路径）
 *  - force         用户正在操作时也强行注入（默认 false → 让位）
 *  - dryRun        只算坐标不注入（安全自检）
 */
export async function clickElementNative(cdp, {
  target, frameId = null, verify, verifyWaitMs = 2000, tries = 2, label = null,
  force = false, dryRun = false, minUserIdleMs = 250, topmostBefore = true, verifyPlan = null,
} = {}) {
  if (typeof verify !== 'function') return { ok: false, err: 'verify-required' };
  const prep = await prepare(cdp, { targetId: null });
  if (!prep.ok) return { ok: false, stage: prep.stage, err: prep.err, detail: prep.detail, trail: [audit({ stage: 'prepare', err: prep.err })] };

  const trail = [];
  for (let attempt = 1; attempt <= tries; attempt++) {
    const snap = await stableRect(cdp, frameId, markExpr(target), { tries: 8, gapMs: 120 });
    if (!snap.ok) { trail.push(audit({ attempt, stage: 'rect', err: snap.err })); await sleep(250); continue; }
    const rect = snap.rect;
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;

    let isSub = false;
    if (frameId) {
      const fs = await cdp.frames().catch(() => []);
      const root = fs.find((f) => !f.parentId);
      isSub = !!root && frameId !== root.frameId;
    }
    let off = { x: 0, y: 0 };
    if (isSub) {
      const o = await frameOffsetChain(cdp, frameId);
      if (!o) { trail.push(audit({ attempt, stage: 'offset', err: 'frame-offset-unknown' })); return { ok: false, reason: 'frame-offset-unknown', trail }; }
      off = o;
    }
    const vx = cx + off.x, vy = cy + off.y;

    const toS = geometry.toScreen(prep.geo, vx, vy);
    if (!toS.ok) {
      trail.push(audit({ attempt, stage: 'geometry', err: toS.err, css: [vx, vy] }));
      // 坐标系可能变了（窗口被挪动/缩放），重测一次
      await prepare(cdp, { targetId: null, force: true });
      await sleep(200);
      continue;
    }
    const rt = geometry.roundTripError(prep.geo, vx, vy);
    if (!rt.ok) { trail.push(audit({ attempt, stage: 'roundtrip', err: rt.err || 'roundtrip-drift', ex: rt.ex, ey: rt.ey })); await sleep(200); continue; }

    if (dryRun) {
      return { ok: true, dryRun: true, wouldClick: [toS.x, toS.y], css: [Math.round(vx), Math.round(vy)], label: snap.label, geo: { scaleX: +prep.geo.scaleX.toFixed(4), scaleY: +prep.geo.scaleY.toFixed(4), origin: [Math.round(prep.geo.originX), Math.round(prep.geo.originY)], residual: prep.geo.residual }, trail: trail.concat([audit({ stage: 'dry-run' })]) };
    }

    if (topmostBefore) await win.topmost(prep.hwnd, true);
    const hit = await native.click(toS.x, toS.y, { force, minUserIdleMs });
    if (!hit.ok) {
      if (topmostBefore) await win.topmost(prep.hwnd, false);
      trail.push(audit({ attempt, stage: 'inject', err: hit.err, at: hit.at }));
      if (hit.err === 'user-active') return { ok: false, reason: 'user-active', hint: hit.hint, trail };
      await sleep(200);
      continue;
    }
    trail.push(audit({ attempt, stage: 'clicked', via: 'native', at: hit.at, label: snap.label }));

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
    await (frameId ? cdp.evaluateInFrame({ frameId }, clearMarkExpr()).catch(() => { }) : cdp.evaluate(clearMarkExpr()).catch(() => { }));
    if (topmostBefore) await win.topmost(prep.hwnd, false);
    if (verdict.ok) {
      return {
        ok: true, via: 'native', attempts: attempt, at: hit.at, css: [Math.round(vx), Math.round(vy)], label: snap.label, trail,
        verify: { decidedBy: verdict.decidedBy, elapsedMs: verdict.elapsedMs, rounds: verdict.rounds, signals: verdict.signals },
      };
    }
    trail.push(audit({ attempt, stage: 'verify', err: verdict.reason, weakOnly: verdict.weakOnly, signals: verdict.signals }));
  }
  return { ok: false, reason: 'all-attempts-failed', via: 'native', trail };
}

/**
 * 统一入口：先 CDP（不打扰），失败再原生（真注入）。
 * 这是给智能体用的那一个函数——它自己决定用哪个后端，调用方不必知道。
 */
export async function clickSmart(cdp, {
  target, frameId = null, verify, verifyWaitMs = 1800, label = null,
  allowNativeFallback = true, dryRun = false, force = false,
} = {}) {
  if (typeof verify !== 'function') return { ok: false, err: 'verify-required' };
  const cdpRes = await clickVerified(cdp, { frameId, target, verify, verifyWaitMs, tries: 2, label });
  if (cdpRes.ok || !allowNativeFallback) return { ...cdpRes, via: cdpRes.via || 'cdp' };

  const natRes = await clickElementNative(cdp, { target, frameId, verify, verifyWaitMs, label, dryRun, force });
  return {
    ...natRes,
    fallback: {
      reason: cdpRes.reason,
      cdpTrail: (cdpRes.trail || []).slice(-4),
    },
  };
}

/** 页面里坐标命中的是什么（诊断用，不用猜） */
export async function describeAt(cdp, x, y) {
  return await cdp.evaluate(probeHitExpr(x, y, { expectIframe: false }))
    .then((j) => JSON.parse(j)).catch((e) => ({ ok: false, err: String(e.message || e) }));
}
