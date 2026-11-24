/**
 * tests/click-dry.mjs — 「点得准」链路自检（不派发点击，绝不改数据）
 *
 * 验证四件事：
 *   1 元素能稳定定位（连续两帧 rect 一致）
 *   2 iframe 偏移链能算出来（算不出就必须报错，不能拿 0 硬点）
 *   3 rect 在视口内
 *   4 elementFromPoint 命中的确实是那个 iframe（没被弹层盖住）
 *
 * 用法：node tests/click-dry.mjs <port> <questionIndex> <optionKey>
 */
import { CDP } from '../core/cdp.mjs';
import { frameOffsetChain, markExpr, probeHitExpr, clearMarkExpr, stableRect } from '../core/act.mjs';
import { readWork, optionElementExpr } from '../core/adapters/chaoxing.mjs';

const port = Number(process.argv[2] || 9223);
const qIndex = Number(process.argv[3] || 1);
const optKey = String(process.argv[4] || 'A');

const cdp = await CDP.connect({ port });
const read = await readWork(cdp);
if (!read.ok) {
  console.log(JSON.stringify({ ok: false, stage: 'read', anomalies: read.anomalies }));
  process.exit(2);
}
const kind = read.kind;
const frameId = read.frameId;
console.log(JSON.stringify({ step: 'read', kind, frameId, questions: read.questions.length }));

const expr = optionElementExpr(kind, qIndex - 1, optKey);
const snap = await stableRect(cdp, frameId, markExpr(expr));
if (!snap.ok) {
  console.log(JSON.stringify({ ok: false, stage: 'stableRect', err: snap.err }));
  process.exit(3);
}
console.log(JSON.stringify({ step: 'stableRect', rect: snap.rect, attempts: snap.attempts, label: snap.label }));

const off = await frameOffsetChain(cdp, frameId);
console.log(JSON.stringify({ step: 'frameOffset', offset: off }));
if (!off) {
  await cdp.evaluateInFrame({ frameId }, clearMarkExpr());
  console.log(JSON.stringify({ ok: false, stage: 'offset', note: '算不出偏移就不许点（这正是"点空"的根因之一）' }));
  process.exit(4);
}

const ax = Math.round(snap.rect.left + snap.rect.width / 2 + off.x);
const ay = Math.round(snap.rect.top + snap.rect.height / 2 + off.y);
const vp = JSON.parse(await cdp.evaluate('JSON.stringify({w:innerWidth,h:innerHeight})'));
const inView = ax >= 0 && ay >= 0 && ax <= vp.w && ay <= vp.h;
console.log(JSON.stringify({ step: 'viewport', at: [ax, ay], viewport: vp, inView }));

const hit = JSON.parse(await cdp.evaluate(probeHitExpr(ax, ay, { expectIframe: true })));
console.log(JSON.stringify({ step: 'hitTest', ...hit }));

await cdp.evaluateInFrame({ frameId }, clearMarkExpr());
cdp.close();

const ok = inView && hit.ok;
console.log(JSON.stringify({ ok, verdict: ok ? '可以点：坐标稳定、偏移已知、命中是 iframe' : '不能点：见上面失败的 stage' }));
process.exit(ok ? 0 : 5);
