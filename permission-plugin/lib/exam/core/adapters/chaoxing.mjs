/**
 * core/adapters/chaoxing.mjs — 超星（学习通）适配器
 *
 * 把两次实战摸清的页面结构固化成代码。三型页面：
 *   A 型 `anc`    随堂测试 / 英语作业：.TiMu + li + input[type=hidden]，在三层 iframe 最里层
 *   B 型 `dowork` 新版作业页：.questionLi + div.answerBg[span[data]] + input#answer<qid>，在顶层
 *   C 型 `exam`   考试页：.questionLi 但选项是文本叶子节点，无 radio
 *
 * 两条硬规则（来自踩坑，不能省）：
 *   1. 写操作后必须回读该题状态；回读不一致 → 重试 ≤2 次 → 仍不一致就标 unverified 并停。
 *   2. 读到的题目必须过 validate()：题数>0、题干非空、选项≥2、无重复题号。不过就报 anomaly，
 *      绝不拿坏数据继续作答（历史上「60 题全是同一题」的假结论就是这么来的）。
 */
import { sleep } from '../cdp.mjs';
import { clickVerified } from '../act.mjs';

// ── 在 frame 里执行的读取表达式（三种页面通吃）──────────────────────────
const READ_JS = `(() => {
  const clean = (s) => (s || '').replace(/\\s+/g, ' ').trim();
  const out = { kind: null, title: '', full: null, score: null, papers: [], questions: [], anomalies: [] };

  // 分数头：'第1次作答 本次成绩0分' / '满分: 25.0'
  const headText = clean(document.body.innerText).slice(0, 400);
  const fullM = headText.match(/满分[:：]?\\s*([\\d.]+)/);
  if (fullM) out.full = parseFloat(fullM[1]);
  const ptr = document.querySelectorAll('[class*=score],[class*=fraction],.mark_score,.totalScore');
  const body = clean(document.body.innerText);
  for (const m of body.matchAll(/第(\\d+)次作答[^0-9]{0,6}([\\d.]+)\\s*分/g)) out.papers.push({ n: +m[1], score: +m[2] });
  const bestM = body.match(/最高成绩[:：]?\\s*([\\d.]+)/);
  const curM = body.match(/本次成绩\\s*([\\d.]+)\\s*分/);
  if (bestM) out.score = parseFloat(bestM[1]);
  else if (out.papers.length) out.score = Math.max(...out.papers.map(p => p.score));
  else if (curM) out.score = parseFloat(curM[1]);

  // B/C 型
  const lis = [...document.querySelectorAll('.questionLi')];
  if (lis.length) {
    out.kind = document.querySelector('input[id^=answer]') ? 'dowork' : 'exam';
    const h1 = document.querySelector('h1,h2,.mark_title,.workTitle,.title');
    out.title = clean(h1 && h1.innerText).slice(0, 120);
    lis.forEach((q, i) => {
      const qid = q.getAttribute('data') || q.id || ('q' + i);
      const h3 = q.querySelector('h3.mark_name') || q.querySelector('h3') || q.querySelector('.mark_name');
      let stem = clean(h3 && h3.innerText);
      stem = stem.replace(/^\\d+\\s*[.、]?\\s*/, '').replace(/\\(\\s*\\d+(\\.\\d+)?\\s*分\\s*\\)/g, '').trim();
      const typeName = (q.getAttribute('typename') || '').trim()
        || (/多选/.test(stem) ? '多选题' : /判断/.test(stem) ? '判断题' : /(填空)/.test(stem) ? '填空题' : '单选题');
      const opts = [];
      for (const bg of q.querySelectorAll('div.answerBg')) {
        const d = bg.querySelector('span[data]');
        const key = d ? d.getAttribute('data') : '';
        let text = clean(bg.innerText);
        text = text.replace(/^[A-Za-z]\\s*[.、]\\s*/, '').replace(/^true$|^false$/i, m => m).trim();
        opts.push({ key, text: text.slice(0, 400) });
      }
      // 考试页：选项是文本叶子节点，且在 form#submitTest 之后
      if (!opts.length) {
        const frag = q.querySelector('.stem_answer,.answerList,.mark_answer') || q;
        const leaves = [...frag.querySelectorAll('*')].filter(e => e.children.length === 0 && /^[A-Z]$/.test(clean(e.innerText)));
        for (const lf of leaves) {
          let sib = lf.nextElementSibling || (lf.parentElement && lf.parentElement.nextElementSibling);
          opts.push({ key: clean(lf.innerText), text: clean(sib && sib.innerText).slice(0, 400) });
        }
      }
      const inp = q.querySelector('input[id^=answer]');
      const cur = inp ? clean(inp.value) : null;
      const text = clean(q.innerText);
      const mineM = text.match(/(?:我的答案|已选)[:：]?\\s*([A-Z]+|true|false|对|错)/i);
      const curText = cur || (mineM ? mineM[1].toUpperCase() : null);
      out.questions.push({
        qid, index: i + 1, type: typeName, stem: stem.slice(0, 800),
        options: opts.slice(0, 12), current: curText || null,
        mineText: mineM ? mineM[1] : null,
      });
    });
  }

  // A 型（随堂测试 / 英语作业）
  if (!lis.length) {
    const timu = [...document.querySelectorAll('.TiMu')];
    if (timu.length) {
      out.kind = 'anc';
      timu.forEach((q, i) => {
        const titleEl = q.querySelector('.Zy_TItle') || q.querySelector('.Zy_TItle1');
        let stem = clean(titleEl && titleEl.innerText);
        stem = stem.replace(/^\\d+\\s*[.、]?\\s*/, '').replace(/[（(]\\s*\\d+(\\.\\d+)?\\s*分\\s*[)）]/g, '').trim();
        const opts = [...q.querySelectorAll('li')].map(li => {
          const t = clean(li.innerText);
          const m = t.match(/^([A-Z])\\s*[.、]?\\s*([\\s\\S]*)$/);
          return m ? { key: m[1], text: m[2].trim().slice(0, 400) } : { key: '', text: t.slice(0, 400) };
        });
        const inp = q.querySelector('input[type=hidden]');
        const text = clean(q.innerText);
        const mineM = text.match(/我的答案[:：]?\\s*([A-Z]+|true|false|对|错)/i);
        out.questions.push({
          qid: 'timu' + i, index: i + 1,
          type: /多选/.test(stem) ? '多选题' : /判断/.test(stem) ? '判断题' : '单选题',
          stem: stem.slice(0, 800), options: opts.slice(0, 12),
          // 查看态（已交卷）下 hidden 域可能不存在，答案只出现在「我的答案：A」里
          current: (inp && clean(inp.value)) || (mineM ? mineM[1].toUpperCase() : null),
          mineText: mineM ? mineM[1] : null,
        });
      });
    }
  }

  // 自证伪
  if (!out.questions.length) out.anomalies.push('no-questions');
  // 拦截页 / 空列表：超星这些页面不是"0 题"，而是"没权限/不给看/本来就没有"，
  // 混在 no-questions 里会被当成"页面没加载好"，反复重试白费时间（交接文档 §4.4 / §3.7）
  {
    const bodyHead = clean(document.body.innerText).slice(0, 1200);
    const blockers = [
      [/无权限的操作/, 'blocked:no-permission'],
      [/考后不允许查看|不允许查看/, 'blocked:answer-sealed'],
      [/请先登录|登录后(?:才)?(?:能)?查看/, 'blocked:need-login'],
      [/暂无考试|没有考试/, 'empty:no-exam'],
      [/暂无作业|没有作业/, 'empty:no-work'],
    ];
    for (const [re, tag] of blockers) if (re.test(bodyHead)) out.anomalies.push(tag);
    // 字体混淆（font-cxsecret）：题干在源码里是错字/私用码位，OCR 与人眼都不对。
    // 一旦存进题库就是污染源，所以必须显式标记出来，禁止题库落盘。
    try {
      const obEls = document.querySelectorAll('font[class*="cxsecret"], .font-cxsecret, [class*="font-cx"], [class*="cx-secret"]').length;
      const styles = Array.from(document.querySelectorAll('style, link[rel=stylesheet]')).map((n) => n.textContent || '').join(' ').slice(0, 40000);
      const obCss = /font-cxsecret|cxsecret|cx-secret/i.test(styles);
      const obText = /[\uE000-\uF8FF]/.test(bodyHead);   // 私用区码位：混淆字体常见特征
      if (obEls > 0 || obCss || obText) {
        out.anomalies.push('font-obfuscated');
        out.fontObfuscated = { elements: obEls, css: obCss, privateUseChars: obText };
      }
    } catch { }
  }
  const stems = new Set();
  for (const q of out.questions) {
    if (!q.stem) out.anomalies.push('empty-stem:' + q.index);
    if (q.options.length < 2 && q.type !== '填空题') out.anomalies.push('few-options:' + q.index);
    const sig = q.stem.slice(0, 60) + '|' + q.options.map(o => o.key + o.text.slice(0, 20)).join(',');
    if (stems.has(sig)) out.anomalies.push('duplicate-question:' + q.index);
    stems.add(sig);
  }
  const dupIdx = new Set(out.questions.map(q => q.index));
  if (out.questions.length > 1 && dupIdx.size !== out.questions.length) out.anomalies.push('index-collision');

  return JSON.stringify(out);
})()`;

const PROBE_JS = `(() => {
  const n = (s) => document.querySelectorAll(s).length;
  return JSON.stringify({ timu: n('.TiMu'), qli: n('.questionLi'), submit: n('#popok,.completeBtn,.btnSubmit'), textLen: (document.body.innerText || '').length });
})()`;

/** 找出真正装题目的那个 frame */
export async function pickQuestionFrame(cdp) {
  const frames = await cdp.frames();
  const scored = [];
  for (const f of frames) {
    try {
      const raw = await cdp.evaluateInFrame({ frameId: f.frameId }, PROBE_JS, { timeoutMs: 6000 });
      const j = typeof raw === 'string' ? JSON.parse(raw) : raw;
      const score = (j.timu || 0) + (j.qli || 0);
      if (score > 0) scored.push({ ...f, ...j, score });
    } catch { }
  }
  scored.sort((a, b) => b.score - a.score);
  return { frame: scored[0] || null, all: scored };
}

/** 统一读取当前题目页 */
export async function readWork(cdp, { frameId } = {}) {
  const picked = frameId ? { frameId } : (await pickQuestionFrame(cdp)).frame;
  if (!picked) return { ok: false, kind: 'none', anomalies: ['no-question-frame'], questions: [], url: await cdp.url() };
  const raw = await cdp.evaluateInFrame({ frameId: picked.frameId }, READ_JS, { timeoutMs: 12000 });
  const data = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return { ok: data.anomalies.length === 0, frameId: picked.frameId, url: await cdp.url(), ...data };
}

/** 把 (frame, 题) 滚动到视口中央并返回可点击坐标；不在视口内就返回 null */
function rectJs(kind, index) {
  return `(() => {
    const kind = ${JSON.stringify(kind)};
    let q;
    if (kind === 'anc') q = document.querySelectorAll('.TiMu')[${index}];
    else q = document.querySelectorAll('.questionLi')[${index}];
    if (!q) return JSON.stringify({ err: 'no-question' });
    q.scrollIntoView({ block: 'center', behavior: 'instant', inline: 'nearest' });
    return JSON.stringify({ ok: true, y: q.getBoundingClientRect().top });
  })()`;
}

/** 选项点击目标坐标（A 型点 li，B/C 型点 span[data] 或它的容器） */
function optionRectJs(kind, index, key) {
  return `(() => {
    const kind = ${JSON.stringify(kind)}, idx = ${index}, key = ${JSON.stringify(key)};
    const q = kind === 'anc' ? document.querySelectorAll('.TiMu')[idx] : document.querySelectorAll('.questionLi')[idx];
    if (!q) return JSON.stringify({ err: 'no-question' });
    let el = null;
    if (kind === 'anc') {
      const lis = [...q.querySelectorAll('li')];
      el = lis.find(li => {
        const t = (li.innerText || '').trim();
        const m = t.match(/^([A-Z])\\s*[.、]?\\s*/);
        return m && m[1] === key;
      }) || null;
    } else {
      const bgs = [...q.querySelectorAll('div.answerBg')];
      for (const bg of bgs) {
        const d = bg.querySelector('span[data]');
        if (d && d.getAttribute('data') === key) { el = bg; break; }
      }
      if (!el) {
        const leaves = [...q.querySelectorAll('*')].filter(e => e.children.length === 0 && (e.innerText || '').trim() === key);
        el = leaves[0] || null;
      }
    }
    if (!el) return JSON.stringify({ err: 'no-option', key });
    el.scrollIntoView({ block: 'center', behavior: 'instant', inline: 'nearest' });
    const r = el.getBoundingClientRect();
    return JSON.stringify({
      ok: true, x: r.left + r.width / 2, y: r.top + r.height / 2,
      inView: r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth,
      w: r.width, h: r.height,
    });
  })()`;
}

/** 回读某题当前答案值（value=隐藏域原文，selected=选项里带选中态的 key） */
function readAnswerJs(kind, index) {
  return `(() => {
    const kind = ${JSON.stringify(kind)}, idx = ${index};
    const q = kind === 'anc' ? document.querySelectorAll('.TiMu')[idx] : document.querySelectorAll('.questionLi')[idx];
    if (!q) return JSON.stringify({ err: 'no-question' });
    if (kind === 'anc') {
      const inp = q.querySelector('input[type=hidden]');
      const sel = [...q.querySelectorAll('li')]
        .filter(li => /\\b(cur|on|selected|active|checked)\\b/i.test(li.className || ''))
        .map(li => { const m = ((li.innerText || '').trim()).match(/^([A-Z])\\s*[.、．]?/); return m ? m[1] : null; })
        .filter(Boolean);
      return JSON.stringify({ value: inp ? (inp.value || '').trim() : null, selected: sel, checked: sel.length });
    }
    const inp = q.querySelector('input[id^=answer]');
    const sel = [...q.querySelectorAll('div.answerBg')]
      .filter(bg => /\\b(cur|on|selected|active|checked)\\b/i.test(bg.className || ''))
      .map(bg => { const d = bg.querySelector('span[data]'); return d ? d.getAttribute('data') : null; })
      .filter(Boolean);
    const checkedRadio = q.querySelectorAll('input:checked').length;
    return JSON.stringify({ value: inp ? (inp.value || '').trim() : null, selected: sel, checked: sel.length || checkedRadio });
  })()`;
}

const normKey = (s) => String(s || '').toUpperCase().replace(/[^A-Z]/g, '');

/** 选项元素的求值表达式（交给 act.clickVerified：必须求出一个元素或 null） */
export function optionElementExpr(kind, idx, key) {
  return `(() => {
    const kind = ${JSON.stringify(kind)}, idx = ${idx}, key = ${JSON.stringify(key)};
    const q = kind === 'anc' ? document.querySelectorAll('.TiMu')[idx] : document.querySelectorAll('.questionLi')[idx];
    if (!q) return null;
    if (kind === 'anc') {
      const lis = [...q.querySelectorAll('li')];
      return lis.find(li => {
        const m = ((li.innerText || '').trim()).match(/^([A-Z])\\s*[.、．]?\\s*/);
        return m && m[1] === key;
      }) || null;
    }
    for (const bg of q.querySelectorAll('div.answerBg')) {
      const d = bg.querySelector('span[data]');
      if (d && d.getAttribute('data') === key) return bg;
    }
    const leaves = [...q.querySelectorAll('*')].filter(e => e.children.length === 0 && (e.innerText || '').trim() === key);
    return leaves[0] || null;
  })()`;
}

/**
 * 给单题作答：每个选项都走 clickVerified
 * （稳定 rect → 视口 → 命中检测防遮挡 → 真实鼠标事件 → 回读系统真值）。
 * 答案只由调用方给，这里绝不猜；回读不过就是没写成。
 */
export async function answerOne(cdp, { frameId, kind, question, answer, tries = 3, verifyWaitMs = 2200, nativeFallback = false, hwnd = 0, preferUia = false }) {
  const rawAns = String(answer ?? '').trim();
  const isJudge = /判断/.test(question.type || '');
  const judgeKey = isJudge && /^(true|false)$/i.test(rawAns) ? rawAns.toLowerCase() : null;
  const keys = judgeKey ? [judgeKey] : (normKey(rawAns) || '').split('');
  if (!keys.length || !keys[0]) return { ok: false, reason: 'empty-answer' };

  const idx = question.index - 1;
  const expected = judgeKey || keys.join('');
  const readBack = async () => {
    const raw = await cdp.evaluateInFrame({ frameId }, readAnswerJs(kind, idx));
    return typeof raw === 'string' ? JSON.parse(raw) : raw;
  };

  const before = await readBack().catch(() => null);
  const log = [];
  for (const key of keys) {
    // 多重快速验证：一次采样拿全状态，多路判定并发命中即返回。
    // 强信号（判成功）：hidden 值 / 「我的答案」文本 / 选中集合 / 单选 checked=1
    // 弱信号（只诊断）：页面文本长度变化（焦点、动画也会触发，不能算成功）
    const verifyPlan = {
      sampler: readBack,
      rules: [
        {
          name: 'answer-value', weight: 'strong',
          test: (st) => {
            if (!st || st.err) return null;
            if (judgeKey) return String(st.value || '').toLowerCase() === key ? { value: st.value } : null;
            return matchAnswer(kind, key, st) ? { value: st.value } : null;
          },
        },
        {
          name: 'selected-set', weight: 'strong',
          test: (st) => {
            const sel = (st && st.selected) || [];
            const has = sel.map((x) => String(x).toUpperCase()).includes(String(key).toUpperCase());
            return has ? { selected: sel } : null;
          },
        },
        {
          // 单选：选中集合恰好一个 —— 能抓住"点了但没取消上一个"的假成功
          name: 'single-checked', weight: 'strong',
          test: (st) => {
            if (kind !== 'single') return null;
            const sel = (st && st.selected) || [];
            return sel.length === 1 && String(sel[0]).toUpperCase() === String(key).toUpperCase() ? { selected: sel } : null;
          },
        },
      ],
      probes: [
        {
          name: 'page-text-change', weight: 'weak',
          fn: async () => {
            const st = await readBack().catch(() => null);
            const sig = st ? JSON.stringify(st).length : 0;
            if (verifyPlan._sig0 === undefined) { verifyPlan._sig0 = sig; return null; }
            return sig !== verifyPlan._sig0 ? { from: verifyPlan._sig0, to: sig } : null;
          },
        },
      ],
    };

    // 选项的可见文本（UIA 按这个匹配，避开坐标/合成事件）
    const uiaText = (() => {
      const opt = (question.options || []).find((o) => String(o.key).toUpperCase() === String(key).toUpperCase());
      const t = opt && opt.text ? String(opt.text).trim() : '';
      return t.length > 1 ? t.slice(0, 40) : null;
    })();

    const res = await clickVerified(cdp, {
      frameId,
      target: optionElementExpr(kind, idx, key),
      label: `q${question.index}:${key}`,
      tries,
      verifyWaitMs,
      verifyPlan,
      // 后台优先：UIA Invoke 不动鼠标、不抢前台（需要 hwnd + 选项可见文本）
      preferUia: preferUia === true && !!hwnd,
      uiaFallback: hwnd && uiaText ? { hwnd, text: uiaText, role: 'ListItem', contains: true } : null,
      // 页面用合成事件点不动时（真机常见），允许切原生 SendInput 兜底
      nativeFallback: nativeFallback === true,
      verify: async () => {
        const st = await readBack();
        return judgeKey ? String((st && st.value) || '').toLowerCase() === key : matchAnswer(kind, key, st);
      },
    });
    log.push(res);
    if (!res.ok) {
      return {
        ok: false, reason: 'click-not-verified:' + (res.reason || ''),
        expected, before, after: await readBack().catch(() => null), log, trail: res.trail || null,
      };
    }
  }
  const after = await readBack().catch(() => null);
  const ok = judgeKey
    ? String((after && after.value) || '').toLowerCase() === judgeKey
    : matchAnswer(kind, expected, after);
  // 把最后一跳的多重验证摘要带出去（哪路信号先成立、各信号命中时间），
  // 这是"为什么这次判成/判败"的唯一证据，别丢在 log 里
  const lastVerify = log.length ? (log[log.length - 1].verify || null) : null;
  return { ok, attempts: log.length, expected, before, after, verify: lastVerify, log };
}

function matchAnswer(kind, expected, state) {
  if (!state || state.err) return false;
  const raw = String(state.value || '').trim();
  const cur = normKey(raw);
  if (/^(true|false)$/i.test(raw)) return raw.toLowerCase() === String(expected).toLowerCase();
  // 隐藏域/输入框是权威值
  if (cur === expected) return true;
  // 没回写时看选中态：优先逐项比对 data 值，再退回数量
  const sel = (state.selected || []).map(x => normKey(x)).filter(Boolean);
  if (sel.length) {
    const joined = [...new Set(sel)].sort().join('');
    if (joined === expected) return true;
  }
  return expected.length > 0 && state.checked === expected.length && !sel.length;
}

const SUBMIT_JS = `(() => {
  const btn = document.querySelector('a.completeBtn') || document.querySelector('.btnSubmit')
    || document.querySelector('.btnBlueSubmit') || [...document.querySelectorAll('a,button,div')].find(e => /^(提交|交卷)$/.test((e.innerText||'').trim()));
  if (!btn) return JSON.stringify({ ok: false, err: 'no-submit-button' });
  btn.click();
  return JSON.stringify({ ok: true, label: (btn.innerText || '').trim().slice(0, 20) });
})()`;

const POPOK_JS = `(() => {
  const ids = ['#popok', '#popOk', '.popok', 'a:not([href])'];
  for (const sel of ids) {
    const els = [...document.querySelectorAll(sel)];
    const hit = els.find(e => /确定|确认|OK/i.test((e.innerText || '').trim()) || e.id === 'popok');
    if (hit) { hit.click(); return JSON.stringify({ ok: true, via: sel, text: (hit.innerText || '').trim().slice(0, 10) }); }
  }
  return JSON.stringify({ ok: false });
})()`;

/** 提交：点提交按钮 → 在顶层与 frame 里都试一次确认弹层 → 回读「已完成」 */
export async function submitWork(cdp, { frameId } = {}) {
  const steps = [];
  try {
    const raw = frameId
      ? await cdp.evaluateInFrame({ frameId }, SUBMIT_JS)
      : await cdp.evaluate(SUBMIT_JS);
    steps.push({ step: 'click-submit', result: typeof raw === 'string' ? JSON.parse(raw) : raw });
  } catch (e) { steps.push({ step: 'click-submit', error: String(e.message || e) }); }
  await sleep(1200);
  for (const target of [null, frameId]) {
    try {
      const raw = target ? await cdp.evaluateInFrame({ frameId: target }, POPOK_JS) : await cdp.evaluate(POPOK_JS);
      const j = typeof raw === 'string' ? JSON.parse(raw) : raw;
      steps.push({ step: 'confirm', target: target ? 'frame' : 'top', result: j });
      if (j.ok) break;
    } catch (e) { steps.push({ step: 'confirm', target: target ? 'frame' : 'top', error: String(e.message || e) }); }
  }
  await sleep(2500);
  const state = await readSubmitState(cdp, frameId);
  // ok 只由回读决定：读不到「已完成/已提交」就不算提交成功
  return { ok: !!(state && state.done), steps, state };
}

const SUBMIT_STATE_JS = `(() => {
  const t = (document.body.innerText || '').replace(/\\s+/g, ' ').slice(0, 600);
  return JSON.stringify({
    done: /已完成|提交成功|已提交/.test(t),
    hasScore: /本次成绩|最高成绩|得分/.test(t),
    head: t.slice(0, 200),
  });
})()`;

export async function readSubmitState(cdp, frameId) {
  try {
    const raw = frameId ? await cdp.evaluateInFrame({ frameId }, SUBMIT_STATE_JS) : await cdp.evaluate(SUBMIT_STATE_JS);
    return typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch (e) { return { err: String(e.message || e) }; }
}

// ── 课程/章节导航 ──────────────────────────────────────────────────────

/**
 * 从课程入口拿到带 enc 的导航地址。
 * 实战结论：直接拼 /mooc2/work/list 会返回「无权限的操作！」，enc 只能从课程页点导航后读 iframe src 得到。
 */
export async function resolveCourseNav(cdp, { courseId, clazzId, cpi = '585470010' }) {
  const entry = `https://mooc1-1.chaoxing.com/mooc-ans/visit/stucoursemiddle?courseid=${courseId}&clazzid=${clazzId}&vc=1&cpi=${cpi}&ismooc2=1&v=2`;
  await cdp.nav(entry, { waitMs: 2500 });
  const info = await cdp.evaluate(`(() => {
    const m = location.href.match(/enc=([0-9a-f]+)/);
    return JSON.stringify({ url: location.href, enc: m ? m[1] : null, title: document.title });
  })()`);
  const base = JSON.parse(info);
  base.courseId = courseId; base.clazzId = clazzId; base.cpi = cpi;
  return base;
}

/** 课程页里点某个导航项（作业/考试/章节），返回对应 iframe 的 src（带正确签名） */
export async function clickNavAndGetSrc(cdp, label) {
  const clicked = await cdp.evaluate(`(() => {
    const as = [...document.querySelectorAll('a')].filter(a => (a.innerText || '').trim().startsWith(${JSON.stringify(label)}));
    if (!as.length) return JSON.stringify({ ok: false });
    as[0].click();
    return JSON.stringify({ ok: true });
  })()`);
  const c = JSON.parse(clicked);
  if (!c.ok) return { ok: false, reason: 'nav-not-found', label };
  await sleep(2600);
  const src = await cdp.evaluate(`(() => {
    const fr = [...document.querySelectorAll('iframe')].map(f => f.src).filter(s => s && s !== 'about:blank');
    return JSON.stringify({ frames: fr, url: location.href });
  })()`);
  const j = JSON.parse(src);
  return { ok: true, label, frames: j.frames, url: j.url };
}

/**
 * 章节页需要页面级 enc（不是课程 enc）。直接从目录页的 toOld() 源码里取。
 */
export async function resolveChapterEnc(cdp, { courseId, clazzId, cpi = '585470010' }) {
  const j = await cdp.evaluate(`(() => {
    try {
      if (typeof toOld !== 'function') return JSON.stringify({ ok: false, reason: 'toOld-missing' });
      const src = toOld.toString();
      const m = src.match(/var\\s+enc\\s*=\\s*["']([0-9a-f]+)["']/);
      return JSON.stringify({ ok: !!m, enc: m ? m[1] : null });
    } catch (e) { return JSON.stringify({ ok: false, reason: String(e) }); }
  })()`);
  const p = JSON.parse(j);
  if (!p.ok) return p;
  return {
    ok: true, enc: p.enc,
    urlFor: (chapterId) => `https://mooc1.chaoxing.com/mycourse/studentstudy?chapterId=${chapterId}&courseId=${courseId}&clazzid=${clazzId}&cpi=${cpi}&enc=${p.enc}&mooc2=1&hidetype=0&fanyaVersion=0`,
  };
}

/** 章节目录树（含 knowledgeId 与完成标记） */
export async function chapterTree(cdp) {
  const raw = await cdp.evaluate(`(() => {
    const out = [];
    for (const e of document.querySelectorAll('div.chapter_item')) {
      const n = (e.innerText || '').trim().replace(/\\s+/g, ' ');
      const id = (e.id || '').replace('cur', '');
      if (!id) continue;
      out.push({ name: n.replace(/\\s*0$/, ''), knowledgeId: id, pending: /\\s0$/.test(n) });
    }
    return JSON.stringify(out);
  })()`);
  const j = JSON.parse(raw);
  return j;
}

// ── 适配器注册 ──────────────────────────────────────────────────────────
import { registerAdapter } from '../registry.mjs';

export const chaoxingAdapter = {
  id: 'chaoxing',
  label: '超星学习通（随堂测试 / 作业 / 考试）',
  kind: 'web',
  capabilities: { read: true, answer: true, submit: true, score: true, nav: true, batch: true },

  detect(probe) {
    if (!probe) return 0;
    const url = String(probe.url || '');
    const d = probe.dom || {};
    let timu = d.timu || 0, qli = d.qli || 0;
    for (const f of (probe.frameQuestions || [])) { timu += f.timu || 0; qli += f.qli || 0; }
    if (timu > 0 || qli > 0) {
      if (/chaoxing\.com/.test(url)) return 1;
      // 题目结构像，但域名不像：给个中等分，让别的适配器有机会争
      return 0.45;
    }
    if (/chaoxing\.com/.test(url)) return 0.6;
    return 0;
  },

  async read(ctx) {
    const r = await readWork(ctx.cdp, { frameId: ctx.cache && ctx.cache.frameId });
    if (ctx.cache && r.frameId) ctx.cache.frameId = r.frameId;
    return { ...r, platform: 'chaoxing' };
  },

  async answerOne(ctx, { question, answer, tries = 3, verifyWaitMs = 2200 }) {
    const kind = (ctx.cache && ctx.cache.kind) || (ctx.cache && ctx.cache.read && ctx.cache.read.kind);
    const frameId = ctx.cache && ctx.cache.frameId;
    if (!kind || !frameId) return { ok: false, reason: 'no-page-context: 先跑一次 read' };
    return answerOne(ctx.cdp, {
      frameId, kind, question, answer, tries, verifyWaitMs,
      nativeFallback: ctx?.options?.nativeFallback === true,
      hwnd: ctx?.hwnd || 0,
      preferUia: ctx?.options?.preferUia === true,
    });
  },

  async submit(ctx) {
    const frameId = ctx.cache && ctx.cache.frameId;
    return submitWork(ctx.cdp, { frameId });
  },

  async score(ctx) {
    const frameId = ctx.cache && ctx.cache.frameId;
    const r = await readWork(ctx.cdp, { frameId });
    return { ok: r.score != null, score: r.score, full: r.full, papers: r.papers, page: r.page || null };
  },

  async nav(ctx, target) {
    if (target && target.url) return ctx.cdp.nav(target.url, { waitMs: target.waitMs ?? 900 });
    return null;
  },

  async listTargets(ctx, { courseId, clazzId, cpi = '585470010' } = {}) {
    const nav = await resolveCourseNav(ctx.cdp, { courseId, clazzId, cpi });
    const src = await clickNavAndGetSrc(ctx.cdp, '章节');
    const ch = await chapterTree(ctx.cdp);
    const enc = await resolveChapterEnc(ctx.cdp, { courseId, clazzId, cpi });
    return { nav, src, chapters: ch, chapterEnc: enc };
  },
};

registerAdapter(chaoxingAdapter);
