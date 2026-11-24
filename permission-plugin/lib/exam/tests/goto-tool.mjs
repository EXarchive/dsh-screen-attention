/**
 * tests/goto-tool.mjs — exam_goto 工具级验收（分步打印，避免静默挂住）
 * 用融合后的工具注册表，不依赖 dispose 关进程。
 */
import { apply } from '../tools.js';

const D = 'C:/Users/Administrator/PycharmProjects/dsh-screen-attention/permission-plugin/lib/exam/tests/fixture';
const t0 = Date.now();
const step = (name, extra = '') => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${name} ${extra}`.trim());
const say = (o) => console.log(JSON.stringify(o));
let ok = true;
const chk = (n, c, e = '') => { console.log((c ? '  ✓ ' : '  ✗ ') + n + (e ? '  ' + e : '')); if (!c) ok = false; };

const tools = new Map();
const ctx = {
  tools: { register(d) { tools.set(d.name, d); return d } },
  on() {}, effect(f) { f() }, injectToSession() {},
  agents: { currentInitiator: () => undefined, get: () => undefined },
  get: () => undefined, log() {}, warn() {},
};
apply(ctx);
step('registered', 'count=' + tools.size);
chk('exam_goto 已注册', tools.has('exam_goto'));

const o = await tools.get('exam_open').execute({ port: 9223, url: `file:///${D}/nav.html` });
step('open', 'ok=' + o.ok);
chk('打开课程页', o.ok === true, o.error || '');

const d = await tools.get('exam_goto').execute({ view: '考试', dryRun: true });
step('dryRun', JSON.stringify(d.found || {}).slice(0, 120));
chk('dryRun 能找到导航项', !!(d.found && d.found.found), JSON.stringify(d.found));

const g = await tools.get('exam_goto').execute({ view: '考试' });
step('goto', 'ok=' + g.ok + ' src=' + String(g.src || '').slice(-48));
chk('点导航 + 拿到 iframe src', g.ok === true, g.reason || '');
chk('src 带当次签名', /enc=/.test(String(g.src || '')), String(g.src || '').slice(-40));

const bad = await tools.get('exam_goto').execute({ view: '不存在的视图' });
step('miss', 'ok=' + bad.ok + ' reason=' + bad.reason);
chk('负例如实报 nav-not-found', bad.ok === false && bad.reason === 'nav-not-found', bad.reason || '');
chk('负例带可行动 hint', typeof bad.hint === 'string' && bad.hint.length > 6);

console.log(ok ? '\nRESULT: PASS' : '\nRESULT: FAIL');
process.exit(ok ? 0 : 1);
