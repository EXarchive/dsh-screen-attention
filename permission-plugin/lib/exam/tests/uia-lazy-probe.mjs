// 假设验证：Chromium 的 UIA 是否"客户端连接后才启用"（先 uia 再 uia_invoke）
import { call as helperCall } from '../core/input/helper.mjs';
const say = (o) => console.log(JSON.stringify(o));

const list = (await helperCall('windows', {}))?.windows || [];
const own = list.find((w) => String(w.title || '').includes('超星'));
if (!own) { say({ step: 'fail', err: 'no-window' }); process.exit(1); }
say({ step: 'window', hwnd: own.hwnd });

const a = await helperCall('uia_invoke', { hwnd: own.hwnd, name: '遵守', role: 'ListItem', contains: true }, { timeoutMs: 30000 });
say({ step: 'invoke-BEFORE-uia', ok: a.ok, error: a.error, scanned: a.scanned, matched: a.matched });

const u = await helperCall('uia', { hwnd: own.hwnd }, { timeoutMs: 30000 });
say({ step: 'uia-list', count: (u?.items || []).length, listItems: (u?.items || []).filter((x) => x.role === 'ListItem').length });

const b = await helperCall('uia_invoke', { hwnd: own.hwnd, name: '遵守', role: 'ListItem', contains: true }, { timeoutMs: 30000 });
say({ step: 'invoke-AFTER-uia', ok: b.ok, error: b.error, scanned: b.scanned, matched: b.matched, used: b.used, text: b.text, candidates: b.candidates });
