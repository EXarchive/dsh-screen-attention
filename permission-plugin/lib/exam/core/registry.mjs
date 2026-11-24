/**
 * core/registry.mjs — 适配器注册表与统一契约
 *
 * 这不是「超星插件」，是「答题器」。超星只是第一个适配器。
 *
 * ── 统一数据契约 ────────────────────────────────────────────────────────
 * Question:
 *   { index, qid, type: '单选题'|'多选题'|'判断题'|'填空题'|'问答题'|'未知',
 *     stem, options: [{key, text}], current }
 * ReadResult:
 *   { ok, platform, page: {title,url,kind}, questions: Question[], anomalies: string[] }
 * AnswerResult:
 *   { ok, attempts, expected, before, after, reason? }
 *
 * ── 适配器接口（实现其中一部分即可，能力用 capabilities 声明）──────────
 * {
 *   id, label, kind: 'web'|'desktop',
 *   capabilities: { read, answer, submit, score, nav, batch },
 *   detect(probe) -> 0..1,          // 识别分，registry 取最高分者
 *   read(ctx), answerOne(ctx,{question,answer}), submit(ctx),
 *   score(ctx), nav(ctx,target), listTargets(ctx)
 * }
 *
 * ctx 至少含：{ transport, cdp?, gui?, options, log }
 *   transport='cdp'    → cdp 是 core/cdp.mjs 的 CDP 实例
 *   transport='gui'    → gui 是 gui.mjs 的 GuiBridge（产出计划 / 执行已授权动作）
 *
 * 铁律：任何 answerOne 都必须自己完成「写后回读」，返回值里的 ok 只能来自回读，
 * 不能来自「我点过了」。
 */

const adapters = [];

export function registerAdapter(adapter) {
  if (!adapter || !adapter.id) throw new Error('adapter 需要 id');
  const i = adapters.findIndex(a => a.id === adapter.id);
  if (i >= 0) adapters[i] = adapter; else adapters.push(adapter);
  return adapter;
}

export function listAdapters() {
  return adapters.map(a => ({ id: a.id, label: a.label, kind: a.kind, capabilities: a.capabilities || {} }));
}

export function getAdapter(id) {
  return adapters.find(a => a.id === id) || null;
}

/** 按 probe 打分挑适配器；显式指定 id 时直接取 */
export async function pickAdapter(probe, { id = null, minScore = 0.2 } = {}) {
  if (id) {
    const a = getAdapter(id);
    if (!a) throw new Error(`没有名为 ${id} 的适配器`);
    return { adapter: a, score: 1, candidates: [] };
  }
  const scored = [];
  for (const a of adapters) {
    let s = 0;
    try { s = Number(await a.detect(probe)) || 0; } catch { s = 0; }
    scored.push({ adapter: a, score: s });
  }
  scored.sort((x, y) => y.score - x.score);
  const top = scored[0];
  if (!top || top.score < minScore) return { adapter: null, score: 0, candidates: scored };
  return { adapter: top.adapter, score: top.score, candidates: scored };
}

/** 构造 probe：把手里所有线索交出来，让适配器自己认领 */
export async function buildProbe({ cdp = null, windowTitle = null, processName = null, deep = true, extra = {} } = {}) {
  const probe = { url: null, title: null, dom: null, frames: null, frameQuestions: [], windowTitle, processName, ...extra };
  if (cdp) {
    try {
      probe.url = await cdp.evaluate('location.href');
      probe.title = await cdp.evaluate('document.title');
      probe.dom = await cdp.evaluate(`(() => {
        const html = document.documentElement ? document.documentElement.outerHTML : '';
        return JSON.stringify({
          len: html.length,
          hasForm: !!document.querySelector('form'),
          radios: document.querySelectorAll('input[type=radio]').length,
          checks: document.querySelectorAll('input[type=checkbox]').length,
          timu: document.querySelectorAll('.TiMu').length,
          qli: document.querySelectorAll('.questionLi').length,
          scripts: [...document.querySelectorAll('script[src]')].map(s => s.src).slice(0, 12),
          gen: (document.querySelector('meta[name=generator]') || {}).content || null,
        });
      })()`);
      try { probe.dom = JSON.parse(probe.dom); } catch { }
    } catch { }
    // 题目常在 iframe 里：只看主文档会认不出页面，这里把各层 frame 的题目数也摸一遍
    if (deep) {
      try {
        probe.frames = (await cdp.frames()).map(f => ({ frameId: f.frameId, url: (f.url || '').slice(0, 160), depth: f.depth }));
        for (const f of probe.frames) {
          if (f.url === 'about:blank' || !f.url) continue;
          if (!/work|knowledge|exam|study|question|answer/i.test(f.url)) continue;
          try {
            const raw = await cdp.evaluateInFrame({ frameId: f.frameId }, `(() => JSON.stringify({
              timu: document.querySelectorAll('.TiMu').length,
              qli: document.querySelectorAll('.questionLi').length,
              radios: document.querySelectorAll('input[type=radio]').length,
              checks: document.querySelectorAll('input[type=checkbox]').length,
              textLen: (document.body.innerText || '').length,
            }))()`, { timeoutMs: 5000 });
            const j = typeof raw === 'string' ? JSON.parse(raw) : raw;
            probe.frameQuestions.push({ url: f.url, ...j });
          } catch { }
        }
      } catch { }
    }
  }
  return probe;
}

/** 汇总 probe 里所有层的题目信号，适配器用这个判分更准 */
export function aggregateSignals(probe) {
  const sum = { timu: 0, qli: 0, radios: 0, checks: 0, textLen: 0 };
  if (probe && probe.dom) {
    sum.timu += probe.dom.timu || 0;
    sum.qli += probe.dom.qli || 0;
    sum.radios += probe.dom.radios || 0;
    sum.checks += probe.dom.checks || 0;
  }
  for (const f of (probe && probe.frameQuestions) || []) {
    sum.timu += f.timu || 0;
    sum.qli += f.qli || 0;
    sum.radios += f.radios || 0;
    sum.checks += f.checks || 0;
    sum.textLen += f.textLen || 0;
  }
  return sum;
}
