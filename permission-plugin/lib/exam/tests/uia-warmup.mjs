// 验证 UIA 树是否需要"预热"：连续几次读取，看节点数是否逐步长出来
import { call as helperCall } from '../core/input/helper.mjs';
const say = (o) => console.log(JSON.stringify(o));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const list = (await helperCall('windows', {}))?.windows || [];
const own = list.map((x) => ({ ...x, d: Math.abs(x.x - 60) + Math.abs(x.y - 60) }))
  .filter((x) => Math.abs(x.x - 60) < 500 && Math.abs(x.y - 60) < 500).sort((a, b) => a.d - b.d)[0];
if (!own) { say({ step: 'fail', err: 'no-window' }); process.exit(1); }
say({ step: 'window', hwnd: own.hwnd, client: { x: own.x, y: own.y } });

for (let i = 1; i <= 4; i++) {
  const u = await helperCall('uia', { hwnd: own.hwnd }, { timeoutMs: 30000 }).catch((e) => ({ err: String(e.message || e) }));
  const items = u?.items || [];
  say({ step: 'uia-' + i, count: items.length, listItems: items.filter((x) => x.role === 'ListItem').length, debug: items[0]?.text });
  await sleep(1000);
}

const inv = await helperCall('uia_invoke', { hwnd: own.hwnd, name: '遵守', role: 'ListItem', contains: true }, { timeoutMs: 30000 });
say({ step: 'invoke', ok: inv.ok, error: inv.error, scanned: inv.scanned, matched: inv.matched, used: inv.used, text: inv.text });
