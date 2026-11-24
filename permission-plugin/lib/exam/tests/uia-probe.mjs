// 看 Chromium 的 UIA 树里有没有页面元素（决定"后台 Invoke 点击"是否可行）
import { call as helperCall } from '../core/input/helper.mjs';

const say = (o) => console.log(JSON.stringify(o));
const list = (await helperCall('windows', {}))?.windows || [];
const own = list.find((w) => String(w.title || '').includes('超星'));
if (!own) { say({ step: 'fail', err: 'fixture-window-not-found', titles: list.map((w) => String(w.title).slice(0, 24)) }); process.exit(1); }
say({ step: 'window', hwnd: own.hwnd, title: String(own.title).slice(0, 40) });

const nodes = await helperCall('uia', { hwnd: own.hwnd }, { timeoutMs: 30000 }).then((d) => d?.items || []).catch((e) => ({ err: String(e.message || e) }));
if (!Array.isArray(nodes)) { say({ step: 'uia-failed', nodes }); process.exit(2); }

say({ step: 'uia-count', count: nodes.length });
const roles = {};
for (const n of nodes) roles[n.role] = (roles[n.role] || 0) + 1;
say({ step: 'roles', roles });
const interesting = nodes.filter((n) => /RadioButton|CheckBox|Button|ListItem|Text/i.test(n.role || '') && n.text).slice(0, 14);
say({ step: 'sample', items: interesting.map((n) => ({ role: n.role, text: String(n.text).slice(0, 24), rect: n.rect })) });
const answers = nodes.filter((n) => /遵守|奉行|选项|题|A、|B、|C、|D、/.test(String(n.text || ''))).slice(0, 12);
say({ step: 'answer-like', items: answers.map((n) => ({ role: n.role, text: String(n.text).slice(0, 30) })) });
