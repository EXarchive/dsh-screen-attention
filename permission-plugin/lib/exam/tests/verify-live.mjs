/**
 * tests/verify-live.mjs — 真点一次，看多重快速验证的现场数据
 *
 * 步骤：夹具页 → 把第 1 题点成 A（制造"需要改"的状态）→ 用 pipeline 写回 C
 * 判据：results[0].verify 必须有 decidedBy / elapsedMs / signals，且 ok=true
 */
import { CDP } from '../core/cdp.mjs';
import { buildProbe, pickAdapter } from '../core/registry.mjs';
import { runPage } from '../core/pipeline.mjs';
import { solverFromAnswers } from '../core/solve.mjs';
import '../core/adapters/chaoxing.mjs';
import '../core/adapters/generic-web.mjs';

const say = (o) => console.log(JSON.stringify(o));
const PORT = 9223;
const BASE = 'file:///C:/Users/Administrator/PycharmProjects/dsh-exam-autopilot/tests/fixture/anc.html';

const cdp = await CDP.connect({ port: PORT });
await cdp.nav(BASE, { waitMs: 900 });

// 1 造状态：第 1 题 → A
await cdp.evaluate(`(() => { const q = document.querySelectorAll('.TiMu')[0]; q.querySelectorAll('li')[0].click(); return 'ok'; })()`);
await new Promise((r) => setTimeout(r, 250));
const st = await cdp.evaluate(`(() => { const q = document.querySelectorAll('.TiMu')[0]; const h = q.querySelector('input[type=hidden]'); return h ? h.value : null; })()`);
say({ step: 'seeded', q1: st });

// 2 选适配器
const probe = await buildProbe({ cdp });
const picked = await pickAdapter(probe, {});
say({ step: 'adapter', id: picked.adapter?.id, score: picked.score });
if (!picked.adapter) process.exit(1);

// 3 真写：C
const ctx = { transport: 'cdp', cdp, cache: {}, options: {} };
const t0 = Date.now();
const out = await runPage({
  cdp, adapter: picked.adapter, ctx, bank: null,
  solver: solverFromAnswers([{ index: 1, answer: 'C' }]),
  options: { dryRun: false, stopOnFail: true, commitBank: false },
});
const wall = Date.now() - t0;

const r0 = (out.results || []).find((r) => r.index === 1);
say({ step: 'result', ok: out.ok, verified: out.summary?.ok, wallMs: wall, attempts: r0?.attempts, stage: out.stage, timings: out.timings });
say({ step: 'verify', r: r0 ? { ok: r0.ok, via: r0.via, reason: r0.reason, after: r0.after, verify: r0.verify } : null });

const v = r0?.verify;
// 只做了一题（其余未答），所以 out.ok(summary.clean) 必然 false —— 判据看这一题本身
const pass = !!(r0?.ok && v && v.decidedBy && Number.isFinite(v.elapsedMs) && Array.isArray(v.signals) && v.signals.length);
console.log(pass ? '\nRESULT: PASS' : '\nRESULT: FAIL');
try { cdp.close(); } catch { }
process.exit(pass ? 0 : 1);
