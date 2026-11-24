/**
 * core/solve.mjs — 决策层：题干 → 答案
 *
 * 铁律：**不知道就是不知道**。
 * 这一层绝不「猜一个」（历史上"全选 A"导致三项 0 分）。没有题库命中、没有 solver 时，
 * 输出 confidence=0 + answer=null，由上层决定是跳过、问人，还是换 solver。
 *
 * 答案来源优先级：
 *   1. bank   本地题库（按题干指纹命中，最高可信）
 *   2. solver 外部求解器（agent 注入的 LLM/规则函数），需自己给 confidence
 *   3. none   未知
 */
import { createHash } from 'node:crypto';

export function fingerprint(q) {
  const norm = (s) => String(s || '')
    .replace(/\s+/g, '')
    .replace(/[（(]\s*\d+(\.\d+)?\s*分\s*[)）]/g, '')
    .replace(/[，。、；：""''！？,.;:!?'"]/g, '');
  const opts = (q.options || []).map(o => norm(o.text)).join('|');
  return createHash('sha1').update(norm(q.stem) + '#' + opts).digest('hex').slice(0, 16);
}

export function normalizeAnswer(q, answer) {
  if (answer == null) return null;
  const s = String(answer).trim();
  if (/^(true|false|对|错|正确|错误|T|F)$/i.test(s)) {
    if (/^(true|对|正确|T)$/i.test(s)) return 'true';
    if (/^(false|错|错误|F)$/i.test(s)) return 'false';
  }
  if (q && q.options && q.options.length) {
    const keys = new Set(q.options.map(o => String(o.key || '').toUpperCase()).filter(Boolean));
    const letters = s.toUpperCase().replace(/[^A-Z]/g, '');
    if (letters && [...letters].every(c => keys.has(c))) return [...new Set(letters.split(''))].sort().join('');
  }
  return s.toUpperCase().replace(/[^A-Z0-9]/g, '') || null;
}

/** 判断题的选项常是 true/false 或 对/错，统一成 true/false */
export function judgeValue(q, answer) {
  if (!q || !/判断/.test(q.type || '')) return null;
  const keys = (q.options || []).map(o => String(o.key || '').toLowerCase());
  if (keys.includes('true') || keys.includes('false')) {
    const v = normalizeAnswer(null, answer);
    if (v === 'true' || v === 'false') return v;
  }
  return null;
}

/**
 * 把「调用方直接给的答案」包成 solver。
 * 用途：模型已经算好整页答案，一次性传进来，插件只负责逐题写入 + 回读，省掉每题一个回合。
 * 注意：这里不做任何推断，给的答案原样用；没给的题返回 null（→ source 'none' → 跳过）。
 */
export function solverFromAnswers(list) {
  const m = new Map((list || []).map(x => [Number(x.index), String(x.answer)]));
  return ({ index }) => {
    const a = m.get(Number(index));
    return a ? { answer: a, confidence: 1, note: 'caller-provided' } : null;
  };
}

/**
 * @param questions 题目数组（readWork().questions）
 * @param opts.bank     {get(fingerprint) -> {answer, ...} | null}
 * @param opts.solver   async ({stem, options, type, index}) => {answer, confidence, note}
 * @param opts.only     null | number[]   只解这些题号
 */
export async function solveQuestions(questions, { bank = null, solver = null, only = null } = {}) {
  const results = [];
  for (const q of questions) {
    if (only && !only.includes(q.index)) {
      results.push({ index: q.index, fingerprint: fingerprint(q), answer: null, confidence: 0, source: 'skipped' });
      continue;
    }
    const fp = fingerprint(q);
    let hit = null;
    if (bank) {
      try { hit = await bank.get(fp); } catch { hit = null; }
    }
    if (hit && hit.answer) {
      let ans = normalizeAnswer(q, hit.answer);
      const jv = judgeValue(q, hit.answer);
      if (jv) ans = jv;
      results.push({
        index: q.index, fingerprint: fp, stem: q.stem, type: q.type,
        answer: ans, confidence: typeof hit.confidence === 'number' ? hit.confidence : 0.95,
        source: 'bank', note: hit.note || null,
      });
      continue;
    }
    if (solver) {
      let r = null;
      try {
        r = await solver({ stem: q.stem, options: q.options, type: q.type, index: q.index, fingerprint: fp });
      } catch (e) {
        results.push({ index: q.index, fingerprint: fp, stem: q.stem, type: q.type, answer: null, confidence: 0, source: 'solver-error', note: String(e.message || e) });
        continue;
      }
      if (r && r.answer) {
        let ans = normalizeAnswer(q, r.answer);
        const jv = judgeValue(q, r.answer);
        if (jv) ans = jv;
        results.push({
          index: q.index, fingerprint: fp, stem: q.stem, type: q.type,
          answer: ans, confidence: typeof r.confidence === 'number' ? r.confidence : 0.6,
          source: 'solver', note: r.note || null,
        });
        continue;
      }
    }
    results.push({ index: q.index, fingerprint: fp, stem: q.stem, type: q.type, answer: null, confidence: 0, source: 'none', note: '题库未命中且无 solver，拒绝猜答' });
  }

  const answered = results.filter(r => r.answer);
  const lowConf = results.filter(r => r.answer && r.confidence < 0.5);
  return {
    total: results.length,
    answered: answered.length,
    unknown: results.length - answered.length,
    lowConfidence: lowConf.length,
    // 全部答出来才算 ready；只要有一题 unknown，默认不放行批量写入
    ready: results.length > 0 && results.length === answered.length,
    results,
  };
}
