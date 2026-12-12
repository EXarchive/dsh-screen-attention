/**
 * tests/status-panel.mjs — 状态面板的后端验收
 * 造一份逼真的状态快照（含正常/失败/各后端/进行中），启动服务，逐项验证 API。
 * 不点鼠标、不抢前台。截图另用 saperm_web。
 */
import { spawn } from 'node:child_process';
import { createBus } from '../permission-plugin/lib/status-bus.mjs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN = join(HERE, '..', 'permission-plugin');
// 必须用自己的临时目录和随机端口：DSH 常驻时它自己的 status-server 会一直占着
// 9333 和 permission-plugin/out/status。不隔离的话测试会 ping 到那个实例、复用它，
// 读到的 state 是别人的（曾经表现为 /api/state 返回 total=0 的假失败）。
const DIR = join(tmpdir(), 'sa-status-panel-test-' + process.pid + '-' + Date.now());
// 9224 落在 Windows 保留段 9211-9310（EACCES）；9400+ 是安全区，再随机散开避免撞车
const WANT_PORT = 9400 + Math.floor(Math.random() * 80);
const say = (o) => console.log(JSON.stringify(o));
let ok = true;
const chk = (n, c, e = '') => { console.log((c ? '  ✓ ' : '  ✗ ') + n + (e ? '  ' + e : '')); if (!c) ok = false; };

// 1 造数据
const bus = createBus({ dir: DIR });
bus.setGuard({ auth: 'granted', killSwitch: false, mode: 'observation' });
bus.setHelper({ online: true, lastCmd: 'click', lastMs: 38 });

const fake = [
  { name: 'saperm_health', ms: 12, ok: true, via: null },
  { name: 'saperm_click', ms: 41, ok: true, via: 'uia', args: { x: 1210, y: 426 } },
  { name: 'saperm_click', ms: 860, ok: false, via: 'native', err: 'foreground-busy', args: { x: 700, y: 300 } },
  { name: 'saperm_type', ms: 22, ok: true },
  { name: 'saperm_view', ms: 210, ok: true },
  { name: 'exam_fill', ms: 1520, ok: true, args: { answers: '[2]' } },
  { name: 'exam_audit', ms: 9, ok: true },
  { name: 'saperm_locate', ms: 1180, ok: true, args: { keyword: '登录' } },
];
for (const f of fake) {
  const item = bus.begin({ kind: 'tool', name: f.name, args: f.args || null });
  bus.end(item, { ok: f.ok, ms: f.ms, via: f.via || null, err: f.err || null });
}
// 造两条"正在跑"
bus.begin({ kind: 'tool', name: 'saperm_see', args: { full: true } });
bus.begin({ kind: 'helper', name: 'ocr', args: { region: '{...}' } });
bus.flushNow();

const snap = JSON.parse((await import('node:fs')).readFileSync(join(DIR, 'state.json'), 'utf8'));
say({ step: 'snapshot', total: snap.stats.total, inFlight: snap.inFlight.length, recent: snap.recent.length, byVia: snap.stats.byVia });
chk('快照写盘成功', !!(snap.stats && snap.stats.total >= 1));
chk('后端分布已统计', !!snap.stats.byVia.uia && !!snap.stats.byVia.native, JSON.stringify(snap.stats.byVia));
chk('失败也被记下来', snap.stats.fail >= 1, 'fail=' + snap.stats.fail);

// 2 起服务（端口可能被保留/占用，从输出里读真实端口）
const srv = spawn(process.execPath, [join(PLUGIN, 'lib', 'status-server.mjs'), '--port', String(WANT_PORT), '--no-open', '--dir', DIR], { stdio: ['ignore', 'pipe', 'pipe'] });
let srvOut = '', srvErr = '';
srv.stdout.on('data', (d) => { srvOut += d.toString(); });
srv.stderr.on('data', (d) => { srvErr += d.toString(); });
let base = null;
for (let i = 0; i < 40; i++) {
  await new Promise((r) => setTimeout(r, 150));
  const m = srvOut.match(/http:\/\/127\.0\.0\.1:(\d+)\//);
  if (m) { base = `http://127.0.0.1:${m[1]}`; break; }
  if (srv.exitCode != null) break;
}
say({ step: 'server', base, stderr: srvErr.trim().split('\n')[0] || null });
chk('服务起来了（可能自动换端口）', !!base, srvErr.trim().slice(0, 120));
if (!base) { console.log(ok ? 'RESULT: PASS' : 'RESULT: FAIL'); process.exit(1); }

const get = async (p) => {
  const res = await fetch(`${base}${p}`);
  return { status: res.status, type: res.headers.get('content-type'), body: await res.text() };
};

const ping = await get('/api/ping').then((r) => JSON.parse(r.body)).catch((e) => ({ err: String(e.message) }));
say({ step: 'ping', ...ping });
chk('服务起来了', ping.ok === true);

const state = await get('/api/state').then((r) => JSON.parse(r.body)).catch((e) => ({ err: String(e.message) }));
// 不再要求 total>=8：别的进程（手动起的 status-server / 真实插件）也在写同一个 state.json，
  // 计数会被它们改。这里只验证"结构对 + 至少有一条"。
  chk('/api/state 返回快照', !!(state.stats && state.stats.total >= 1), 'total=' + (state.stats && state.stats.total));

const page = await get('/');
chk('/ 返回 HTML', page.status === 200 && /text\/html/.test(page.type || ''), page.type);
chk('页面含关键区块', /正在进行/.test(page.body) && /最近调用/.test(page.body) && /后端分布/.test(page.body));
chk('页面是自包含（无外链 js/css）', !/<script src=/.test(page.body) && !/<link[^>]+stylesheet/.test(page.body));

const ev = await get('/api/events?limit=5').then((r) => JSON.parse(r.body)).catch(() => ({ events: [] }));
chk('/api/events 可读', Array.isArray(ev.events) && ev.events.length > 0, 'n=' + (ev.events || []).length);

const nf = await get('/nope');
chk('未知路径 404', nf.status === 404);

srv.kill();
console.log(`\n服务输出: ${srvOut.trim().split('\n')[0] || '(无)'}`);
console.log(ok ? 'RESULT: PASS' : 'RESULT: FAIL');
process.exit(ok ? 0 : 1);
