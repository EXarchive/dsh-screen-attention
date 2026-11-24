/**
 * core/verify.mjs — 每次点击后的多重快速验证
 *
 * 为什么不用单个布尔：
 *   单探针（等一个 DOM 值变）有两个坑：
 *   ① 慢——值往往滞后于 UI（class 先变、hidden 后写），只能干等；
 *   ② 假阳性——焦点高亮、hover 动画、loading 骨架都会让"看起来变了"，
 *      但系统真值没变（历史事故：勾了 59 题只登记 1 题）。
 *
 * 所以改成**多信号、分级采信、短轮询**：
 *   strong（强）—— 系统真值：hidden 值 / 我的答案文本 / checked / aria-checked / data-* 状态
 *   weak  （弱）—— 只说明"发生了事"：目标元素 class 变化、页面文本变化、像素差、焦点
 * 判据：
 *   任一 strong 成立 → ok=true，并记录是哪路信号先成立（用于诊断"为什么以前慢"）
 *   只有 weak 成立     → ok=false, weakOnly=true（**不算成功**，只提示"有反应但没落地"）
 *   全部不成立         → ok=false, noSignal=true
 *
 * 速度：所有信号**并发**采样，gapMs 默认 110ms；命中即返回，不等满窗口。
 */

/**
 * @param {object} opts
 *  - sampler    async()=>payload        每轮**只调一次**的采样器（把全状态一次取回，省往返）
 *  - rules      [{name, weight, test:(payload)=>any}]   在同一份 payload 上多路判定（真·多重）
 *  - probes     [{name, weight, fn}]    独立探针（各跑各的，用于跨源交叉，如像素/网络）
 *  - timeoutMs 总窗口（默认 1000ms，点击后通常 300ms 内就能定论）
 *  - gapMs     轮询间隔（默认 110ms）
 *  - minStrong 需要几个 strong 才算过（默认 1）
 */
export async function fastVerify({ sampler = null, rules = [], probes = [], timeoutMs = 1000, gapMs = 110, minStrong = 1 } = {}) {
  const t0 = Date.now();
  const list = probes.filter((p) => p && typeof p.fn === 'function');
  const ruleList = rules.filter((r) => r && typeof r.test === 'function');
  if (!list.length && !ruleList.length) return { ok: false, err: 'no-probes', elapsedMs: 0, signals: [] };

  const hits = new Map();   // name -> {weight, value, atMs}
  let rounds = 0;
  let lastPayload = null;

  while (Date.now() - t0 <= timeoutMs) {
    rounds++;
    // 采样器每轮只调一次
    let payload;
    if (sampler) {
      try { payload = await sampler(); } catch (e) { payload = undefined; }
      lastPayload = payload;
    }

    const settled = [];
    // 同源多路判定（共享一次 payload）
    for (const r of ruleList) {
      let v = null;
      try { v = payload === undefined ? null : r.test(payload); } catch { v = null; }
      settled.push({ name: r.name, weight: r.weight || 'strong', v });
    }
    // 独立探针（跨源）
    if (list.length) {
      const ps = await Promise.all(list.map(async (p) => {
        try { return { name: p.name, weight: p.weight || 'strong', v: await p.fn() }; }
        catch (e) { return { name: p.name, weight: p.weight || 'strong', v: null, err: String(e.message || e) }; }
      }));
      settled.push(...ps);
    }

    for (const s of settled) if (s.v && !hits.has(s.name)) hits.set(s.name, { weight: s.weight, value: s.v, atMs: Date.now() - t0 });

    const strongHits = [...hits.values()].filter((h) => h.weight === 'strong');
    if (strongHits.length >= minStrong) {
      const ordered = [...hits.entries()].sort((a, b) => a[1].atMs - b[1].atMs);
      return {
        ok: true, elapsedMs: Date.now() - t0, rounds,
        decidedBy: ordered[0] ? ordered[0][0] : null,
        signals: ordered.map(([name, h]) => ({ name, weight: h.weight, atMs: h.atMs, value: h.value })),
      };
    }
    await new Promise((r) => setTimeout(r, gapMs));
  }

  const weakOnly = hits.size > 0 && [...hits.values()].every((h) => h.weight === 'weak');
  return {
    ok: false,
    reason: weakOnly ? 'weak-only-signal' : 'no-signal',
    weakOnly,
    hint: weakOnly ? '有反应但系统真值没变（焦点/动画/loading 之类），不算成功' : undefined,
    elapsedMs: Date.now() - t0,
    rounds,
    payload: lastPayload === undefined ? null : lastPayload,
    signals: [...hits.entries()].map(([name, h]) => ({ name, weight: h.weight, atMs: h.atMs, value: h.value })),
  };
}

/**
 * 把"一个旧式 verify 布尔函数"包装成 strong 单探针，保证向后兼容：
 * 老的 adapter 不改也能吃到 fastVerify 的并发与诊断。
 */
export function probeFromBoolean(name, fn, weight = 'strong') {
  return { name, weight, fn: async () => { const v = await fn(); return v ? true : null; } };
}

/** 常用探针工厂：DOM 状态读取（在指定 frame 里求值，返回 JSON） */
export function domProbe(cdp, { name = 'dom', frameId = null, expr, pick = null, weight = 'strong' } = {}) {
  return {
    name, weight,
    fn: async () => {
      const raw = frameId
        ? await cdp.evaluateInFrame({ frameId }, expr)
        : await cdp.evaluate(expr);
      const v = typeof raw === 'string' ? (() => { try { return JSON.parse(raw); } catch { return raw; } })() : raw;
      return pick ? pick(v) : v;
    },
  };
}

/** 页面像素/文本变化探针（weak）：只证明"界面动了"，不能当成功 */
export function changeProbe(cdp, { name = 'page-change', expr = 'document.body.innerText.length' } = {}) {
  let baseline = null;
  return {
    name, weight: 'weak',
    fn: async () => {
      const v = await cdp.evaluate(expr).catch(() => null);
      if (baseline === null) { baseline = v; return null; }
      return String(v) !== String(baseline) ? { from: baseline, to: v } : null;
    },
  };
}
