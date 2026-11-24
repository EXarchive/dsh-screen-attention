/**
 * tests/status-live.mjs — 融合后的端到端 + 监测台真实数据
 *
 * 走真实工具链（mock ctx 注册融合后的 59 个工具）：
 *   exam_open → exam_fill(真点两次) → exam_status(带页面探测与历史)
 * 判据：
 *   1 exam_fill 两次都 ok（第二次是 A→C 真写）
 *   2 exam_status 的 board 里有「上一轮」与「历史」，且能报后端分布/验证耗时
 *   3 probePage 能读出题数与当前答案
 */
import { apply } from '../tools.js';

const tools = new Map();
const ctx = {
  tools: { register(d) { tools.set(d.name, d); return d } },
  on() {}, effect(f) { f() }, injectToSession() {},
  agents: { currentInitiator: () => undefined, get: () => undefined },
  get: () => undefined, log() {}, warn() {},
};
const dispose = apply(ctx);
const say = (o) => console.log(JSON.stringify(o));
let ok = true;
const chk = (n, c, e = '') => { console.log((c ? '  ✓ ' : '  ✗ ') + n + (e ? '  ' + e : '')); if (!c) ok = false; };

const open = await tools.get('exam_open').execute({ port: 9223, url: 'file:///C:/Users/Administrator/PycharmProjects/dsh-screen-attention/permission-plugin/lib/exam/tests/fixture/anc.html' });
const openAdapters = (open.candidates || open.adapters || []).map?.((c) => c.id || c.adapter?.id || c) || [];
say({ step: 'open', ok: open.ok, adapter: open.adapter || null, candidates: openAdapters.slice(0, 4), url: String(open.url || '').slice(-24) });
chk('exam_open 连上', open.ok === true, open.error || '');
chk('页面有适配器认领（chaoxing 在候选里）', open.adapter === 'chaoxing' || openAdapters.includes('chaoxing'), JSON.stringify(openAdapters.slice(0, 3)));

// 用 CDP 直接把第 1 题设成 A（绕开题库优先级），再用工具写 C → 必然真点
const cdpForSeed = (await import('../core/cdp.mjs')).CDP;
const c0 = await cdpForSeed.connect({ port: 9223 });
await c0.evaluate(`document.querySelectorAll('.TiMu')[0].querySelectorAll('li')[0].click(); 'ok'`);
await new Promise((r) => setTimeout(r, 250));
const seeded = await c0.evaluate(`document.querySelectorAll('.TiMu')[0].querySelector('input[type=hidden]').value`);
say({ step: 'seeded', q1: seeded });
try { c0.close(); } catch { }

const f2 = await tools.get('exam_fill').execute({ answers: [{ index: 1, answer: 'C' }], dryRun: false, only: [1] });
const r2 = (f2.results || [])[0] || {};
say({ step: 'fill-C', ok: f2.ok, verified: f2.verified, via: r2.via, reason: r2.reason, verify: r2.verify });
chk('写 C 是真写（不是 already-this-answer）', r2.ok === true && r2.reason !== 'already-this-answer', 'ok=' + r2.ok + ' reason=' + r2.reason);
chk('带回多重验证摘要', !!(r2.verify && r2.verify.decidedBy), JSON.stringify(r2.verify && { decidedBy: r2.verify.decidedBy, ms: r2.verify.ms }));

const st = await tools.get('exam_status').execute({ probePage: true, history: 3, json: true });
const b = st.board;
say({ step: 'status-summary', red: b.summary.red, warn: b.summary.warn, sections: b.sections.map((s) => s.title) });
chk('监测台有「上一轮」', b.sections.some((s) => s.title === '上一轮'));
chk('监测台有「历史」', b.sections.some((s) => s.title === '历史'));
chk('监测台有「页面」', b.sections.some((s) => s.title === '页面'));

const page = b.sections.find((s) => s.title === '页面');
const pageRow = page ? page.rows.map((r) => r.item + '=' + r.value).join(' | ') : '';
say({ step: 'page', detail: pageRow });
chk('页面探测读到了题数', /题数=5/.test(pageRow), pageRow);

const hist = st.history || [];
say({ step: 'history', runs: hist.length, latest: hist[0] ? { stage: hist[0].stage, ok: hist[0].ok, okCount: hist[0].okCount, timings: hist[0].timings } : null });
chk('历史里记到了运行', hist.length >= 1, 'runs=' + hist.length);

console.log(b.sections.length ? '\n--- 渲染文本 ---\n' + (await tools.get('exam_status').execute({ probePage: false })).text : '');
chk('文本渲染可用', typeof (await tools.get('exam_status').execute({})).text === 'string');

if (typeof dispose === 'function') { try { await dispose(); } catch { } }
console.log(ok ? '\nRESULT: PASS' : '\nRESULT: FAIL');
process.exit(ok ? 0 : 1);
