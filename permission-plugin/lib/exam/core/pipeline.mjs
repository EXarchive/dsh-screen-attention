/**
 * core/pipeline.mjs — 把循环下沉到代码里（解决「反应迟钝」）
 *
 * 迟钝的根因不是模型慢，是**每一小步都要回到模型**：
 * 读一页 → 模型想 → 点一下 → 模型看 → 再点…… 一次点击一个回合，几十题就是几十个回合。
 * 这里的做法是把「读→校验→决策→写→回读」整圈放进一次调用，
 * 只有三种情况才回到模型：异常、低置信、要提交。
 *
 * 同时守住两条底线：
 *   · 任何写入前必须有答案（solve 没答案就跳过，绝不猜）
 *   · 任何结果 ok 只能来自回读（adapter.answerOne 的返回值），不能来自"我点过了"
 */
import { DriftGuard, pollUntil, summarize, validateRead, bankSafe } from './guard.mjs';
import { solveQuestions } from './solve.mjs';
import { sleep } from './cdp.mjs';

/** 等题目真正出现（替代固定 sleep） */
export async function waitForQuestions(cdp, adapter, ctx, { timeoutMs = 12000, gapMs = 300, minCount = 1 } = {}) {
  let last = null;
  const r = await pollUntil(async () => {
    last = await adapter.read(ctx);
    const n = (last.questions || []).length;
    return n >= minCount ? last : null;
  }, { timeoutMs, gapMs, desc: 'questions-appear' });
  return r.ok ? last : (last || { ok: false, questions: [], anomalies: ['questions-timeout'] });
}

/**
 * 跑一页：读 → 自证伪 → 解 → 逐题写并回读 → 汇总
 *
 * @param options.dryRun      true=只读+算，不写（默认 true，安全默认）
 * @param options.only        只做这些题号
 * @param options.stopOnFail  某题写入失败就整体停（默认 true）
 * @param options.commitBank  回读通过的答案写入题库（默认 true）
 */
export async function runPage({ cdp, adapter, ctx, bank = null, solver = null, options = {} } = {}) {
  const {
    dryRun = true, only = null, stopOnFail = true, commitBank = true,
    readTimeoutMs = 12000, verifyWaitMs = 2200,
  } = options;

  const timings = { read: 0, solve: 0, write: 0 };

  const tRead = Date.now();
  const read = await waitForQuestions(cdp, adapter, ctx, { timeoutMs: readTimeoutMs });
  timings.read = Date.now() - tRead;
  // 上下文自动保鲜：adapter.answerOne 依赖 ctx.cache 里的 frameId/kind/read。
  // 以前这层缓存由插件壳自己做，CLI 或脚本直调 runPage 就会撞 "no-page-context"。
  if (ctx && read && read.ok !== false) {
    ctx.cache = ctx.cache || {};
    if (read.frameId) ctx.cache.frameId = read.frameId;
    if (read.kind) ctx.cache.kind = read.kind;
    ctx.cache.read = read;
  }
  const v = validateRead(read);
  if (!v.ok) {
    return { stage: 'read', ok: false, read, validation: v, results: [], summary: { total: 0, ok: 0, failed: 0, clean: false } };
  }

  const tSolve = Date.now();
  const solved = await solveQuestions(read.questions, { bank, solver, only });
  timings.solve = Date.now() - tSolve;
  if (!solved.answered) {
    return { stage: 'solve', ok: false, read, solved, validation: v, results: [], summary: { total: 0, ok: 0, failed: 0, clean: false }, note: '没有可用的答案来源，已停止（拒绝猜答）' };
  }

  const plan = solved.results.map(r => ({
    index: r.index, answer: r.answer, confidence: r.confidence, source: r.source,
    stem: (r.stem || '').slice(0, 60),
  }));

  if (dryRun) {
    return { stage: 'solved', ok: solved.ready, dryRun: true, read, solved, plan, validation: v, results: [], summary: { total: read.questions.length, ok: 0, failed: 0, clean: false } };
  }

  const drift = new DriftGuard({ maxSame: 2 });
  const results = [];
  for (const r of solved.results) {
    const q = read.questions.find(x => x.index === r.index);
    if (!q) { results.push({ index: r.index, ok: false, reason: 'question-missing' }); continue; }
    if (!r.answer) { results.push({ index: r.index, ok: false, reason: 'no-answer' }); if (stopOnFail) break; continue; }

    // 幂等：页面已经是这个答案就跳过（不白点一次，也不制造假成功）
    const curNorm = String(q.current || '').toUpperCase().replace(/[^A-Z]/g, '');
    const wantNorm = String(r.answer || '').toUpperCase().replace(/[^A-Z]/g, '');
    if (curNorm && wantNorm && curNorm === wantNorm) {
      results.push({ index: r.index, qid: q.qid, answer: r.answer, expected: r.answer, ok: true, skipped: true, reason: 'already-this-answer', fp: r.fingerprint, stem: q.stem, source: r.source });
      continue;
    }

    const sig = (q.stem || '').slice(0, 40) + '|' + (q.options || []).map(o => o.key + (o.text || '').slice(0, 12)).join(',');
    const d = drift.feed(sig);
    if (d.drifted) {
      results.push({ index: r.index, ok: false, reason: 'drift-detected:' + d.reason, signature: d.signature });
      break; // 漂移必须停，继续跑只会污染更多题
    }

    let ar;
    const tWrite = Date.now();
    try {
      ar = await adapter.answerOne(ctx, { question: q, answer: r.answer, tries: 3, verifyWaitMs });
    } catch (e) {
      ar = { ok: false, reason: 'answer-threw: ' + String(e.message || e) };
    }
    timings.write += Date.now() - tWrite;
    results.push({
      index: r.index, qid: q.qid, answer: r.answer, expected: r.answer,
      ok: !!ar.ok, attempts: ar.attempts ?? null, reason: ar.ok ? null : (ar.reason || 'unknown'),
      after: ar.after ?? null, via: ar.via || 'click', fp: r.fingerprint, stem: q.stem, source: r.source,
      // 多重快速验证的诊断：哪一路信号先成立、花了几毫秒、各信号命中时间
      verify: ar.verify ?? null,
    });
    if (!ar.ok && stopOnFail) break;
  }

  const sum = summarize(results);
  // 题库安全：字体混淆的题干指纹不可信 → 只作答，不落库（否则以后会按错误指纹命中）
  const bankOk = bankSafe(read);
  if (commitBank && bank && sum.clean && bankOk.ok) {
    bank.commitVerified(results.map(r => ({ fp: r.fp, answer: r.answer, stem: r.stem, source: r.source, confidence: 0.95, verified: r.ok })));
  }
  return { stage: 'done', ok: sum.clean, read, solved, plan, results, summary: sum, validation: v, timings, bank: bankOk };
}

/**
 * 顺序跑多个页面（批量扫分数 / 批量作答）。
 * 每页之间用「等条件」而不是等固定时间；任何一页异常默认不中断扫描（扫分数场景），
 * 但作答场景用 stopOnFail 严格停。
 */
export async function runBatch({ cdp, adapter, ctxFor, targets, options = {}, onEach = null } = {}) {
  const rows = [];
  const { gapMs = 400, pageTimeoutMs = 20000 } = options;
  for (let i = 0; i < targets.length; i++) {
    const t = targets[i];
    const ctx = ctxFor ? await ctxFor(t, i) : ctxFor;
    let row = { i, target: t };
    try {
      if (t.url) await cdp.nav(t.url, { waitMs: 600 });
      const read = await waitForQuestions(cdp, adapter, ctx, { timeoutMs: pageTimeoutMs });
      const v = validateRead(read);
      row = { ...row, url: await cdp.url(), ok: v.ok, questions: (read.questions || []).length, score: read.score ?? null, full: read.full ?? null, anomalies: v.fatal, page: read.page || null };
      if (onEach) await onEach(row, read);
    } catch (e) {
      row = { ...row, ok: false, error: String(e.message || e) };
    }
    rows.push(row);
    await sleep(gapMs);
  }
  return rows;
}
