import { CDP } from '../core/cdp.mjs';
const cdp = await CDP.connect({ port: Number(process.argv[2] || 9223) });
console.log('url =', await cdp.url());
console.log('title =', await cdp.title());
const frames = await cdp.frames();
for (const f of frames) {
  let probe = null;
  try {
    const raw = await cdp.evaluateInFrame({ frameId: f.frameId }, `(() => JSON.stringify({
      timu: document.querySelectorAll('.TiMu').length,
      qli: document.querySelectorAll('.questionLi').length,
      radios: document.querySelectorAll('input[type=radio]').length,
      textLen: (document.body.innerText || '').length,
      head: (document.body.innerText || '').replace(/\\s+/g,' ').slice(0, 80),
    }))()`, { timeoutMs: 6000 });
    probe = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch (e) { probe = { err: String(e.message || e).slice(0, 80) }; }
  console.log(`[${f.depth}] ${f.url.slice(0, 110)}`);
  console.log('     ', JSON.stringify(probe));
}
cdp.close();
