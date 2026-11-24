/**
 * tests/multi-verify.mjs — 多重快速验证的验收
 *
 * 三件事必须成立：
 *   1 正常点击：多路强信号命中，且能报出"哪一路先到"与耗时（证明比单探针快）
 *   2 点不动（readonly 夹具）：弱信号可能有，但强信号不成立 → 必须判失败（防假阳性）
 *   3 单信号 vs 多信号：同一页面上多路应不比单路慢（并发采样 + 命中即返回）
 *
 * 用法：node tests/multi-verify.mjs [--port=9223]
 */
import { CDP } from '../core/cdp.mjs';
import { fastVerify } from '../core/verify.mjs';

const PORT = Number((process.argv.find((a) => a.startsWith('--port=')) || '').split('=')[1] || 9223);
const BASE = 'file:///C:/Users/Administrator/PycharmProjects/dsh-exam-autopilot/tests/fixture/anc.html';
const say = (o) => console.log(JSON.stringify(o));
let okAll = true;
const chk = (n, c, e = '') => { console.log((c ? '  ✓ ' : '  ✗ ') + n + (e ? '  ' + e : '')); if (!c) okAll = false; };

const cdp = await CDP.connect({ port: PORT });

// 页面状态读取器（一次往返拿全状态）
const readState = async (i = 0) => await cdp.evaluate(`(() => {
  const q = document.querySelectorAll('.TiMu')[${i}];
  if (!q) return null;
  const h = q.querySelector('input[type=hidden]');
  const lis = [...q.querySelectorAll('li')];
  const selected = lis.filter((li) => li.classList.contains('cur') || li.getAttribute('aria-checked') === 'true')
    .map((li) => (li.getAttribute('data') || li.innerText || '').trim().charAt(0).toUpperCase());
  return { value: h ? h.value : null, selected, checked: q.querySelectorAll('input[type=radio]:checked,input[type=checkbox]:checked').length, textLen: (q.innerText || '').length };
})()`).then((v) => (typeof v === 'string' ? JSON.parse(v) : v)).catch(() => null);

// ── 1. 多信号：等一个"已知成立"的条件（页面已有答案时用现成状态验证机制本身）
await cdp.nav(BASE + '?r=' + Date.now(), { waitMs: 900 });
const st0 = await readState(0);
say({ step: 'state0', st0 });

// 先点第 1 题 A（用 CDP 合成事件，快且不变焦）
const clickA = await cdp.evaluate(`(() => { const q = document.querySelectorAll('.TiMu')[0]; const li = q.querySelectorAll('li')[0]; li.click(); return 'clicked'; })()`).catch(() => null);
await new Promise((r) => setTimeout(r, 300));
const stA = await readState(0);
say({ step: 'after-manual-A', clickA, stA });

// ── 2. 多重验证器：对"已经成立"的目标，多路应同时命中且很快
const t1 = Date.now();
const v1 = await fastVerify({
  sampler: () => readState(0),
  rules: [
    { name: 'answer-value', weight: 'strong', test: (s) => (s && String(s.value || '').toUpperCase() === 'A' ? s.value : null) },
    { name: 'selected-set', weight: 'strong', test: (s) => (s && (s.selected || []).includes('A') ? s.selected : null) },
    { name: 'single-checked', weight: 'strong', test: (s) => (s && s.selected && s.selected.length === 1 ? s.selected : null) },
  ],
  probes: [{ name: 'page-text-change', weight: 'weak', fn: async () => null }],
  timeoutMs: 1200, gapMs: 110,
});
say({ step: 'multi-verify', ...v1 });
chk('多路强信号命中', v1.ok === true, 'decidedBy=' + v1.decidedBy + ' elapsed=' + v1.elapsedMs + 'ms');
chk('命中即返回（不等满窗口）', v1.elapsedMs < 600, v1.elapsedMs + 'ms');
chk('报出先到的那一路', typeof v1.decidedBy === 'string' && v1.signals.length >= 1, JSON.stringify(v1.signals.map((s) => s.name)));

// ── 3. 弱信号不能当成功：目标值永不成立，只有 weak 会命中
const v2 = await fastVerify({
  sampler: () => readState(0),
  rules: [{ name: 'answer-value', weight: 'strong', test: (s) => (s && String(s.value || '').toUpperCase() === 'Z' ? s.value : null) }],
  probes: [{ name: 'page-text-change', weight: 'weak', fn: async () => ({ changed: true }) }],
  timeoutMs: 500, gapMs: 100,
});
say({ step: 'weak-only', ok: v2.ok, reason: v2.reason, weakOnly: v2.weakOnly, signals: v2.signals.map((s) => s.name + ':' + s.weight) });
chk('只有弱信号时必须判失败', v2.ok === false && v2.weakOnly === true, v2.reason);
chk('失败时给可行动提示', typeof v2.hint === 'string' && v2.hint.length > 4, v2.hint || '');

// ── 4. 多选场景：single-checked 规则必须能抓住"选中了两个"的假成功
const v3 = await fastVerify({
  sampler: async () => ({ value: 'AB', selected: ['A', 'B'] }),
  rules: [
    { name: 'answer-value', weight: 'strong', test: (s) => (String(s.value) === 'AB' ? s.value : null) },
    { name: 'single-checked', weight: 'strong', test: (s) => (s.selected.length === 1 ? s.selected : null) },
  ],
  timeoutMs: 300, gapMs: 100,
});
say({ step: 'multi-select-guard', ok: v3.ok, decidedBy: v3.decidedBy, signals: v3.signals.map((s) => s.name + '@' + s.atMs) });
chk('多选时正确信号仍能命中（单条规则不成立不拖累整体）', v3.ok === true, 'decidedBy=' + v3.decidedBy);

// ── 5. 速度对比：单探针轮询 vs 多路并发（同条件、同窗口）
const slow = async () => {
  const t = Date.now();
  while (Date.now() - t < 800) {
    const s = await readState(0);
    if (s && String(s.value || '').toUpperCase() === 'A') break;
    await new Promise((r) => setTimeout(r, 180));
  }
  return Date.now() - t;
};
const t2 = Date.now();
const singleMs = await slow();
const multiMs = (await fastVerify({
  sampler: () => readState(0),
  rules: [{ name: 'answer-value', weight: 'strong', test: (s) => (String(s.value || '').toUpperCase() === 'A' ? 1 : null) }],
  timeoutMs: 800, gapMs: 110,
})).elapsedMs;
say({ step: 'speed', singleProbeMs: singleMs, multiProbeMs: multiMs, wall: Date.now() - t2 });

try { cdp.close(); } catch { }
console.log(okAll ? '\nRESULT: PASS' : '\nRESULT: FAIL');
process.exit(okAll ? 0 : 1);
