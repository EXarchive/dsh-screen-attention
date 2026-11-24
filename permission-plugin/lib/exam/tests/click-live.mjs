/**
 * tests/click-live.mjs — 真实点击一次，把「点前 / 点后 / 轮询」全打印出来
 * 用于定位「点了但回读不变」到底是页面不让点，还是回读读错。
 *
 * 用法：node tests/click-live.mjs <port> <qIndex> <key>
 */
import { CDP, sleep } from '../core/cdp.mjs';
import { readWork } from '../core/adapters/chaoxing.mjs';
import { stableRect, markExpr, frameOffsetChain, probeHitExpr, clearMarkExpr } from '../core/act.mjs';
import { optionElementExpr } from '../core/adapters/chaoxing.mjs';

const port = Number(process.argv[2] || 9223);
const qi = Number(process.argv[3] || 1);
const key = String(process.argv[4] || 'C');

const cdp = await CDP.connect({ port });
const read = await readWork(cdp);
const { kind, frameId } = read;
console.log('kind=', kind, 'frame=', frameId);

const idx = qi - 1;
const STATE = `(() => {
  const kind='${kind}', idx=${idx};
  const q = kind === 'anc' ? document.querySelectorAll('.TiMu')[idx] : document.querySelectorAll('.questionLi')[idx];
  if (!q) return JSON.stringify({err:'no-question'});
  const inp = kind === 'anc' ? q.querySelector('input[type=hidden]') : q.querySelector('input[id^=answer]');
  const lis = kind === 'anc'
    ? [...q.querySelectorAll('li')].map(li => ({ cls: li.className, t: (li.innerText||'').trim().slice(0,12) }))
    : [...q.querySelectorAll('div.answerBg')].map(bg => ({ cls: bg.className, t: (bg.innerText||'').trim().slice(0,12) }));
  return JSON.stringify({ value: inp ? inp.value : null, opts: lis });
})()`;

const state = async () => JSON.parse(await cdp.evaluateInFrame({ frameId }, STATE));
console.log('before =', JSON.stringify(await state()));

const snap = await stableRect(cdp, frameId, markExpr(optionElementExpr(kind, idx, key)));
console.log('snap =', JSON.stringify(snap));
const off = await frameOffsetChain(cdp, frameId);
console.log('offset =', JSON.stringify(off));
const ax = Math.round(snap.rect.left + snap.rect.width / 2 + off.x);
const ay = Math.round(snap.rect.top + snap.rect.height / 2 + off.y);
const hit = JSON.parse(await cdp.evaluate(probeHitExpr(ax, ay, { expectIframe: true })));
console.log('hit =', JSON.stringify(hit), 'at', ax, ay);

await cdp.mouseClick(ax, ay);
await cdp.evaluateInFrame({ frameId }, clearMarkExpr());
console.log('clicked');

for (let i = 0; i < 8; i++) {
  await sleep(300);
  console.log(`  after ${(i + 1) * 300}ms =`, JSON.stringify(await state()));
}
cdp.close();
