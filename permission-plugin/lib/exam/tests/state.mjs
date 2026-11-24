import { CDP } from '../core/cdp.mjs';
const c = await CDP.connect({ port: Number(process.argv[2] || 9223) });
const r = await c.evaluate(`JSON.stringify([...document.querySelectorAll('.TiMu')].map(q => ({
  hidden: q.querySelector('input[type=hidden]') ? q.querySelector('input[type=hidden]').value : null,
  cur: [...q.querySelectorAll('li.cur')].map(li => li.dataset.key).join(''),
  mine: (q.querySelector('.mine') || {}).textContent || null,
})))`);
console.log(JSON.stringify(JSON.parse(r), null, 1));
console.log('state =', await c.evaluate(`(document.getElementById('state')||{}).textContent || null`));
c.close();
