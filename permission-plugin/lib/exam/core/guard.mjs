/**
 * core/guard.mjs — 主动检查：解决「不会主动检查」
 *
 * 所有事故的共同形状：脚本自己说成功了，没人去核对。
 * 这个文件提供四道闸，任何一道不过就不许往下走：
 *
 *   ① validateRead()   读到的题目先自证伪（题数/题干/选项/重复）
 *   ② driftCheck()     连续两题回读到一模一样的状态 → 大概率「读错了/点的是同一处」，立即停
 *   ③ reconcile()      提交后拿分数对账，期望分与实际分两张单子必须能对上
 *   ④ smoke()          批量前先做 1 题，输出「预期 vs 实际」给人过目
 */

export async function pollUntil(fn, { timeoutMs = 5000, gapMs = 150, desc = 'condition' } = {}) {
  const t0 = Date.now();
  let last;
  while (Date.now() - t0 < timeoutMs) {
    try { last = await fn(); } catch (e) { last = { err: String(e.message || e) }; }
    if (last) return { ok: true, value: last, waitedMs: Date.now() - t0 };
    await new Promise(r => setTimeout(r, gapMs));
  }
  return { ok: false, value: last, waitedMs: Date.now() - t0, desc };
}

/** ① 读取结果自证伪。返回 {ok, fatal[], warn[]} */
export function validateRead(read) {
  const fatal = [];
  const warn = [];
  if (!read) return { ok: false, fatal: ['no-read-result'], warn };
  const qs = read.questions || [];
  if (!qs.length) fatal.push('no-questions');
  if (read.anomalies && read.anomalies.length) {
    for (const a of read.anomalies) {
      // blocked:* = 拦截页（无权限/答卷封存/未登录）→ 页面根本不是题库，继续跑没意义
      // empty:*   = 列表本来就是空的（暂无作业/暂无考试）→ 不是故障，但也没题可做
      if (/^no-|^blocked:|^empty:/.test(a) || /duplicate|collision|empty-stem/.test(a)) fatal.push(a);
      else warn.push(a);
    }
  }
  const withStem = qs.filter(q => q.stem && q.stem.length >= 2);
  if (qs.length && withStem.length === 0) fatal.push('all-stems-empty');
  if (qs.length && withStem.length < qs.length) warn.push(`empty-stem-count:${qs.length - withStem.length}`);
  const noOpts = qs.filter(q => (q.options || []).length < 2 && q.type !== '填空题' && q.type !== '问答题');
  if (noOpts.length) fatal.push('questions-without-options:' + noOpts.map(q => q.index).join(','));
  // 题号必须是 1..n 连续
  const idx = qs.map(q => q.index).sort((a, b) => a - b);
  for (let i = 0; i < idx.length; i++) if (idx[i] !== i + 1) { fatal.push('index-not-contiguous'); break; }
  return { ok: fatal.length === 0, fatal, warn };
}

/**
 * ③ 题库安全：题干能不能入库。
 *
 * 字体混淆（font-cxsecret）时 DOM 里的题干是私用区码位/错字，OCR 与人眼都不对。
 * 这种题干一旦按指纹落库，以后同一道题就会被"正确"地匹配到错误答案 —— 污染源。
 * 所以字体混淆只允许"读+答"，禁止入题库。
 */
export function bankSafe(read) {
  const anomalies = (read && read.anomalies) || [];
  const ob = anomalies.find((a) => a === 'font-obfuscated');
  if (ob) {
    return {
      ok: false,
      reason: 'font-obfuscated',
      hint: '题干被 font-cxsecret 混淆（源码里是私用区码位），指纹不可信；本次不写题库。要入库先用 vision-skills 截图 OCR 校对',
      detail: (read && read.fontObfuscated) || null,
    };
  }
  return { ok: true };
}

/** ② 漂移检测：连续相同的回读状态说明「读到/点到的是同一处」 */export class DriftGuard {
  constructor({ maxSame = 2 } = {}) {
    this.maxSame = maxSame;
    this.prev = null;
    this.sameCount = 0;
    this.hits = [];
  }
  /** @param signature 一题的「题干前 40 字 + 选项 key 串」 */
  feed(signature) {
    if (this.prev === signature) {
      this.sameCount++;
      if (this.sameCount >= this.maxSame) {
        return { drifted: true, reason: 'identical-signature-streak', count: this.sameCount, signature: signature.slice(0, 80) };
      }
    } else {
      this.prev = signature;
      this.sameCount = 1;
    }
    return { drifted: false, count: this.sameCount };
  }
  reset() { this.prev = null; this.sameCount = 0; }
}

/** ③ 分数对账：期望分 vs 页面实际分 */
export function reconcile({ expected = null, actual = null, full = null, tolerance = 0 }) {
  if (actual == null) return { ok: false, reason: 'no-actual-score' };
  if (expected == null) return { ok: true, reason: 'no-expectation', actual, full };
  const diff = Math.abs(actual - expected);
  return {
    ok: diff <= tolerance,
    expected, actual, full, diff,
    reason: diff <= tolerance ? 'match' : 'mismatch',
  };
}

/**
 * ④ 冒烟：只做 1 题，把「读出什么 / 算什么 / 点成什么 / 系统回读什么」四段摆出来。
 * 判据写死：四段都在、且第 4 段等于第 2 段，才算可以放大。
 */
export function smokeVerdict({ question, solved, answerResult, readback }) {
  const checks = [];
  checks.push({ name: 'read', ok: !!(question && question.stem), detail: question ? question.stem.slice(0, 40) : null });
  checks.push({ name: 'solved', ok: !!(solved && solved.answer), detail: solved ? solved.answer : null });
  checks.push({ name: 'clicked-verified', ok: !!(answerResult && answerResult.ok), detail: answerResult ? (answerResult.reason || 'ok') : null });
  const expect = solved && solved.answer ? String(solved.answer).toUpperCase() : null;
  const got = readback && (readback.value || readback.checked);
  checks.push({
    name: 'readback-equals-answer', ok: !!(expect && got != null && String(got).toUpperCase().replace(/[^A-Z]/g, '') === expect.replace(/[^A-Z]/g, '')),
    detail: { expect, got },
  });
  return { ok: checks.every(c => c.ok), checks };
}

/** 汇总一次运行的结论，供报告用 */
export function summarize(results) {
  const total = results.length;
  const ok = results.filter(r => r.ok).length;
  const failed = results.filter(r => !r.ok);
  return {
    total, ok, failed: failed.length,
    failedDetail: failed.map(r => ({ index: r.index, reason: r.reason, attempts: r.attempts ?? null })),
    clean: failed.length === 0 && total > 0,
  };
}
