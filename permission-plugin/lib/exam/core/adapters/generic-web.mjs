/**
 * core/adapters/generic-web.mjs — 通用 Web 表单型题目适配器
 *
 * 目标：不写专门适配器也能干活的网站——问卷星、各类在线测评、自建 LMS、
 * 企业培训考试、学校自研答题页。只要题目是「input[type=radio|checkbox] + 文字选项」就能读能答。
 *
 * 为什么按 input 分组而不是按「题号正则」切 DOM：
 *   题号正则千奇百怪（1. / 1、/ （1）/ 第1题 / Q1），一改版就失效；
 *   而 radio/checkbox 的 name 分组是浏览器自己保证的语义，最稳。
 *
 * 自证伪（硬要求，来自「60 题全是同一题」的事故）：
 *   题数为 0、题干为空、选项 < 2、多题题干互相重复 → 写进 anomalies 并让 ok:false。
 */
import { sleep } from '../cdp.mjs';
import { registerAdapter } from '../registry.mjs';

const EXTRACT_JS = `(() => {
  const clean = (s) => (s || '').replace(/\\s+/g, ' ').trim();
  const inputs = [...document.querySelectorAll('input[type=radio],input[type=checkbox]')]
    .filter(i => !i.disabled && i.offsetParent !== null || document.querySelectorAll('input[type=radio],input[type=checkbox]').length < 5);
  const out = { questions: [], anomalies: [] };
  if (!inputs.length) { out.anomalies.push('no-radio-checkbox'); return JSON.stringify(out); }

  // 分组：优先 name；没 name 就用「最近的、包含同组 input 的容器」的序号
  const groups = new Map();
  let anon = 0;
  for (const inp of inputs) {
    let key = inp.name ? 'n:' + inp.name : null;
    if (!key) {
      // 找最近的块级祖先里，与该 input 同 type 的 input 集合
      let el = inp.parentElement, k = 0;
      while (el && el !== document.body && k < 6) {
        const sib = [...el.querySelectorAll('input[type=' + inp.type + ']')];
        if (sib.length >= 2 && sib.length <= 10) { key = 'a' + (anon + (el.__examGid || (el.__examGid = ++anon))); break; }
        el = el.parentElement; k++;
      }
      if (!key) key = 'solo:' + (anon++);
    }
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(inp);
  }

  const optText = (inp) => {
    if (inp.id) {
      const l = document.querySelector('label[for="' + CSS.escape(inp.id) + '"]');
      if (l) return clean(l.innerText);
    }
    const lab = inp.closest('label');
    if (lab) return clean(lab.innerText);
    const p = inp.parentElement;
    if (p && p.innerText && clean(p.innerText).length <= 120) return clean(p.innerText);
    return inp.value || '';
  };

  let idx = 0;
  for (const [key, arr] of groups) {
    idx++;
    // 容器：能同时装下这一组 input 的最小公共祖先
    let container = arr[0].parentElement;
    while (container && !(arr.every(i => container.contains(i)))) container = container.parentElement;
    container = container || document.body;

    const opts = arr.map((inp, i) => {
      const raw = optText(inp);
      const m = raw.match(/^([A-Ha-h])\\s*[.、．:：)）]?\\s*([\\s\\S]*)$/);
      const key = (inp.value && /^[A-Ha-h]$/.test(inp.value)) ? inp.value.toUpperCase()
        : (m ? m[1].toUpperCase() : String.fromCharCode(65 + i));
      const text = (m ? m[2] : raw).trim().slice(0, 400);
      return { key, text, value: inp.value, checked: !!inp.checked, idx: i };
    });

    // 题干 = 容器文本 - 各选项文本
    let stem = clean(container.innerText);
    for (const o of opts) {
      const t = clean(o.text);
      if (t) stem = stem.split(t).join(' ');
    }
    stem = stem.replace(/\\s+/g, ' ').replace(/^(\\d+|[一二三四五六七八九十]+)\\s*[.、．)）]\\s*/, '').trim();

    const type = arr[0].type === 'radio'
      ? (/判断|对错/.test(stem) || opts.length === 2 && opts.every(o => /^(对|错|正确|错误|true|false|√|×)$/i.test(o.text)) ? '判断题' : '单选题')
      : '多选题';

    const current = opts.filter(o => o.checked).map(o => o.checked ? o.key : '').join('') || null;
    out.questions.push({
      index: idx, qid: key, type,
      stem: stem.slice(0, 800),
      options: opts.map(({ key, text }) => ({ key, text })),
      current,
    });
  }

  if (!out.questions.length) out.anomalies.push('no-question');
  const seen = new Map();
  for (const q of out.questions) {
    if (!q.stem) out.anomalies.push('empty-stem:' + q.index);
    if (q.options.length < 2) out.anomalies.push('few-options:' + q.index);
    const sig = q.stem.slice(0, 80);
    if (seen.has(sig)) out.anomalies.push('duplicate-stem:' + q.index + '~' + seen.get(sig));
    else seen.set(sig, q.index);
  }
  return JSON.stringify(out);
})()`;

/** 定位并点击某个选项（按分组 key + 选项 key），返回点击前后状态 */
function clickOptionJs(qid, key, qIndex) {
  return `(() => {
    const clean = (s) => (s || '').replace(/\\s+/g, ' ').trim();
    const inputs = [...document.querySelectorAll('input[type=radio],input[type=checkbox]')];
    const targetQid = ${JSON.stringify(qid)};
    // 优先按 name 精确定位
    let arr = [];
    if (targetQid.startsWith('n:')) arr = inputs.filter(i => i.name === targetQid.slice(2));
    if (!arr.length) {
      // 退化：按题序找第 qIndex 组（与读取同序）
      const groups = new Map(); let anon = 0;
      for (const inp of inputs) {
        let k = inp.name ? 'n:' + inp.name : null;
        if (!k) { let el = inp.parentElement, n = 0;
          while (el && el !== document.body && n < 6) {
            const s = [...el.querySelectorAll('input[type=' + inp.type + ']')];
            if (s.length >= 2 && s.length <= 10) { k = 'a' + (anon + (el.__examGid || (el.__examGid = ++anon))); break; }
            el = el.parentElement; n++; }
          if (!k) k = 'solo:' + (anon++); }
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push(inp);
      }
      arr = [...groups.values()][${qIndex} - 1] || [];
    }
    if (!arr.length) return JSON.stringify({ ok: false, err: 'group-not-found' });

    const optText = (inp) => {
      if (inp.id) { const l = document.querySelector('label[for="' + CSS.escape(inp.id) + '"]'); if (l) return clean(l.innerText); }
      const lab = inp.closest('label'); if (lab) return clean(lab.innerText);
      const p = inp.parentElement; return clean(p && p.innerText) || inp.value || '';
    };
    let hit = null;
    for (let i = 0; i < arr.length; i++) {
      const inp = arr[i];
      const raw = optText(inp);
      const m = raw.match(/^([A-Ha-h])\\s*[.、．:：)）]?\\s*/);
      const k = (inp.value && /^[A-Ha-h]$/.test(inp.value)) ? inp.value.toUpperCase() : (m ? m[1].toUpperCase() : String.fromCharCode(65 + i));
      if (k === ${JSON.stringify(String(key).toUpperCase())}) { hit = inp; break; }
    }
    if (!hit) return JSON.stringify({ ok: false, err: 'option-not-found', key: ${JSON.stringify(String(key))} });

    const lab = (hit.id && document.querySelector('label[for="' + CSS.escape(hit.id) + '"]')) || hit.closest('label') || hit;
    lab.scrollIntoView({ block: 'center', behavior: 'instant', inline: 'nearest' });
    const r = lab.getBoundingClientRect();
    return JSON.stringify({
      ok: true, x: r.left + r.width / 2, y: r.top + r.height / 2,
      inView: r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth,
      checked: !!hit.checked, tag: lab.tagName,
    });
  })()`;
}

function readCheckedJs(qid, qIndex) {
  return `(() => {
    const inputs = [...document.querySelectorAll('input[type=radio],input[type=checkbox]')];
    const q = ${qIndex} - 1;
    const groups = new Map(); let anon = 0;
    for (const inp of inputs) {
      let k = inp.name ? 'n:' + inp.name : null;
      if (!k) { let el = inp.parentElement, n = 0;
        while (el && el !== document.body && n < 6) {
          const s = [...el.querySelectorAll('input[type=' + inp.type + ']')];
          if (s.length >= 2 && s.length <= 10) { k = 'a' + (anon + (el.__examGid || (el.__examGid = ++anon))); break; }
          el = el.parentElement; n++; }
        if (!k) k = 'solo:' + (anon++); }
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(inp);
    }
    const arr = [...groups.values()][q] || [];
    const out = [];
    for (let i = 0; i < arr.length; i++) {
      const inp = arr[i];
      if (!inp.checked) continue;
      let k = '';
      const lab = inp.closest('label');
      const t = ((inp.id && document.querySelector('label[for="' + CSS.escape(inp.id) + '"]')) || lab || inp.parentElement);
      const raw = (t && t.innerText || '').replace(/\\s+/g, ' ').trim();
      const m = raw.match(/^([A-Ha-h])\\s*[.、．:：)）]?/);
      k = (inp.value && /^[A-Ha-h]$/.test(inp.value)) ? inp.value.toUpperCase() : (m ? m[1].toUpperCase() : String.fromCharCode(65 + i));
      out.push(k);
    }
    return JSON.stringify({ checked: out.sort().join('') });
  })()`;
}

const SUBMIT_CANDIDATES = [
  'button[type=submit]', 'input[type=submit]',
  'button:has-text("提交")', 'button:has-text("交卷")', 'button:has-text("完成")',
  'a:has-text("提交")', 'a:has-text("交卷")',
];

export const genericWeb = {
  id: 'generic-web',
  label: '通用 Web 表单型题目（radio/checkbox + 文字选项）',
  kind: 'web',
  capabilities: { read: true, answer: true, submit: true, score: true, nav: false, batch: false },

  detect(probe) {
    if (!probe) return 0;
    let { timu = 0, qli = 0, radios = 0, checks = 0 } = probe.dom || {};
    for (const f of (probe.frameQuestions || [])) {
      timu += f.timu || 0; qli += f.qli || 0; radios += f.radios || 0; checks += f.checks || 0;
    }
    if (timu || qli) return 0; // 交给专门适配器
    const n = radios + checks;
    if (n === 0) return 0;
    // 有表单 + 一堆 radio/checkbox 就是通用题页的特征
    return Math.min(0.75, 0.35 + n / 100);
  },

  async read(ctx) {
    const cdp = ctx.cdp;
    const raw = await cdp.evaluate(EXTRACT_JS);
    const data = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const url = await cdp.url();
    const title = await cdp.title();
    return {
      ok: data.anomalies.length === 0 && data.questions.length > 0,
      platform: 'generic-web',
      page: { title, url, kind: 'form' },
      questions: data.questions,
      anomalies: data.anomalies,
    };
  },

  async answerOne(ctx, { question, answer, tries = 3 }) {
    const cdp = ctx.cdp;
    const expected = String(answer || '').toUpperCase().replace(/[^A-Z]/g, '') || (answer === 'true' ? 'A' : answer === 'false' ? 'B' : '');
    if (!expected) return { ok: false, reason: 'empty-answer' };
    const log = [];
    for (let attempt = 1; attempt <= tries; attempt++) {
      for (const key of expected.split('')) {
        const raw = await cdp.evaluate(clickOptionJs(question.qid, key, question.index));
        const r = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (!r.ok) { log.push({ attempt, key, err: r.err }); continue; }
        if (!r.inView) { log.push({ attempt, key, err: 'not-in-view' }); continue; }
        await cdp.mouseClick(r.x, r.y);
        log.push({ attempt, key, clicked: [Math.round(r.x), Math.round(r.y)] });
        await sleep(150);
      }
      await sleep(250);
      const st = JSON.parse(await cdp.evaluate(readCheckedJs(question.qid, question.index)));
      if (st.checked === expected.split('').sort().join('')) {
        return { ok: true, attempts: attempt, expected, after: st, log };
      }
    }
    const st = JSON.parse(await cdp.evaluate(readCheckedJs(question.qid, question.index)));
    return { ok: false, reason: 'readback-mismatch', expected, after: st, log };
  },

  async submit(ctx) {
    const cdp = ctx.cdp;
    const clicked = await cdp.evaluate(`(() => {
      const sels = ${JSON.stringify(SUBMIT_CANDIDATES)};
      const texts = ['提交','交卷','完成','保存并提交'];
      const all = [...document.querySelectorAll('button,input[type=submit],a,[role=button]')];
      const btn = all.find(e => texts.some(t => ((e.innerText||e.value||'').trim()).startsWith(t)));
      if (!btn) return JSON.stringify({ ok: false, err: 'no-submit-button' });
      btn.click();
      return JSON.stringify({ ok: true, label: (btn.innerText||btn.value||'').trim().slice(0,20) });
    })()`);
    const c = typeof clicked === 'string' ? JSON.parse(clicked) : clicked;
    await sleep(1500);
    return { ok: c.ok, steps: [{ step: 'click-submit', result: c }] };
  },

  async score(ctx) {
    const cdp = ctx.cdp;
    const raw = await cdp.evaluate(`(() => {
      const t = (document.body.innerText || '').replace(/\\s+/g, ' ');
      const full = t.match(/(?:满分|总分)[:：]?\\s*([\\d.]+)/);
      const got = t.match(/(?:得分|成绩|本次成绩)[:：]?\\s*([\\d.]+)/);
      return JSON.stringify({ full: full ? parseFloat(full[1]) : null, score: got ? parseFloat(got[1]) : null, head: t.slice(0, 300) });
    })()`);
    const j = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return { ok: j.score != null, ...j };
  },
};

registerAdapter(genericWeb);
