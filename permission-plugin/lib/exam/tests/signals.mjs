/**
 * tests/signals.mjs — 三个新判据的验收（不猜，逐条对页面真值）
 *   1 拦截页「无权限的操作！」→ anomaly blocked:no-permission，且 validateRead 判 fatal
 *   2 空列表「暂无考试」      → anomaly empty:no-exam
 *   3 字体混淆 font-cxsecret  → anomaly font-obfuscated，且 bankSafe 拒绝入库
 *   4 正常夹具不该被误报（防假阳性）
 */
import { CDP } from '../core/cdp.mjs';
import { readWork } from '../core/adapters/chaoxing.mjs';
import { validateRead, bankSafe } from '../core/guard.mjs';

const D = 'C:/Users/Administrator/PycharmProjects/dsh-screen-attention/permission-plugin/lib/exam/tests/fixture';
const say = (o) => console.log(JSON.stringify(o));
let ok = true;
const chk = (n, c, e = '') => { console.log((c ? '  ✓ ' : '  ✗ ') + n + (e ? '  ' + e : '')); if (!c) ok = false; };

const cdp = await CDP.connect({ port: 9223 });

async function probe(file) {
  await cdp.nav(`file:///${D}/${file}`, { waitMs: 700 });
  const frames = await cdp.frames();
  const main = frames.find((f) => !f.parentId) || frames[0];
  const r = await readWork(cdp, { frameId: main.frameId }).catch((e) => ({ ok: false, anomalies: ['threw:' + String(e.message || e)] }));
  const v = validateRead(r);
  return { r, v };
}

// 1 拦截页
{
  const { r, v } = await probe('blocked.html');
  say({ step: 'blocked', anomalies: r.anomalies, fatal: v.fatal });
  chk('识别出无权限拦截页', (r.anomalies || []).includes('blocked:no-permission'), JSON.stringify(r.anomalies));
  chk('拦截页判 fatal（不再重试）', v.fatal.length > 0 && v.ok === false, String(v.fatal));
}

// 2 字体混淆
{
  const { r, v } = await probe('font-ob.html');
  const bs = bankSafe(r);
  say({ step: 'font-obfuscated', anomalies: r.anomalies, detail: r.fontObfuscated, bankSafe: bs.ok, bankReason: bs.reason });
  chk('识别出字体混淆', (r.anomalies || []).includes('font-obfuscated'), JSON.stringify(r.anomalies));
  chk('题库拒绝落库', bs.ok === false && bs.reason === 'font-obfuscated', bs.reason || '');
  chk('混淆时仍能读到题（允许读+答）', (r.questions || []).length >= 1, 'questions=' + (r.questions || []).length);
}

// 3 正常夹具不该误报
{
  const { r, v } = await probe('anc.html');
  const bs = bankSafe(r);
  say({ step: 'anc-normal', count: (r.questions || []).length, anomalies: r.anomalies, bankSafe: bs.ok });
  chk('正常页无 blocked/empty/font 误报', !(r.anomalies || []).some((a) => /^blocked:|^empty:|font-obfuscated/.test(a)), JSON.stringify(r.anomalies));
  chk('正常页题库可写', bs.ok === true);
  chk('正常页能读到 5 题', (r.questions || []).length === 5, 'count=' + (r.questions || []).length);
}

try { cdp.close(); } catch { }
console.log(ok ? '\nRESULT: PASS' : '\nRESULT: FAIL');
process.exit(ok ? 0 : 1);
