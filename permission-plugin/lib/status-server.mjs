/**
 * lib/status-server.mjs — 状态面板（只读，独立进程）
 *
 * 干什么：把插件写出的状态快照渲染成一个网页，显示 AI 操作插件时的各种状态
 *   —— 正在跑什么、每次调用的耗时与结果、走了哪个后端（cdp/uia/native）、
 *      helper 在干什么、权限/急停、失败原因、统计分布。
 *
 * 用法：
 *   node lib/status-server.mjs                 # 默认 127.0.0.1:9224，自动打开浏览器
 *   node lib/status-server.mjs --port 9225 --no-open
 *
 * 铁律：只读。不点鼠标、不抢前台、不改插件状态；只监听 127.0.0.1。
 */
import { createServer } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';

const HERE = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const PORT = Number(argOf('--port', process.env.SA_STATUS_PORT || 9333));
const DIR = argOf('--dir', join(HERE, '..', 'out', 'status'));
const NO_OPEN = argv.includes('--no-open');
// 端口候选：9224 曾撞上 Windows 保留段（9211-9310 → EACCES），所以默认 9333 并自动顺延。
// 查保留段：netsh int ipv4 show excludedportrange protocol=tcp
const PORT_CANDIDATES = [PORT, 9333, 9334, 9335, 18080, 28080, 38080].filter((p, i, a) => p > 0 && a.indexOf(p) === i);

const readJson = (f, d) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return d; } };
const stateFile = join(DIR, 'state.json');
const eventsFile = join(DIR, 'events.jsonl');

function tailEvents(limit = 60) {
  if (!existsSync(eventsFile)) return [];
  try {
    const lines = readFileSync(eventsFile, 'utf8').trim().split('\n');
    return lines.slice(-limit).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean).reverse();
  } catch { return []; }
}

const PAGE = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>屏幕插件状态面板</title>
<style>
  :root{--bg:#0f1419;--card:#1a2129;--line:#2b3a45;--fg:#e6edf3;--dim:#8b98a5;--ok:#3fb950;--bad:#f85149;--warn:#d29922;--accent:#58a6ff}
  *{box-sizing:border-box}
  body{margin:0;background:var(--bg);color:var(--fg);font:13px/1.5 "Segoe UI","Microsoft YaHei",sans-serif}
  header{display:flex;align-items:center;gap:14px;padding:12px 18px;background:#131a21;border-bottom:1px solid var(--line);position:sticky;top:0;z-index:5}
  header h1{font-size:15px;margin:0;font-weight:600}
  .pill{padding:2px 9px;border-radius:10px;background:#22303c;color:var(--dim);font-size:12px}
  .pill.on{background:#16331f;color:var(--ok)} .pill.off{background:#3a1d1d;color:var(--bad)}
  main{padding:14px 18px 40px;max-width:1500px}
  .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:12px;margin-bottom:14px}
  .card{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:11px 13px}
  .card h2{font-size:12px;margin:0 0 7px;color:var(--dim);font-weight:600;letter-spacing:.4px}
  .big{font-size:21px;font-weight:600}
  .kv{display:flex;justify-content:space-between;padding:2px 0;color:var(--dim)}
  .kv b{color:var(--fg);font-weight:500}
  table{width:100%;border-collapse:separate;border-spacing:0;background:var(--card);border:1px solid var(--line);border-radius:8px;overflow:hidden}
  th,td{padding:6px 10px;text-align:left;border-bottom:1px solid var(--line);font-size:12px;white-space:nowrap}
  /* 表头不用 sticky：表格只有几行，吸顶在样式上反而会把 thead 画到数据行下面（实测过） */
  th{background:#131a21;color:var(--dim);font-weight:600}
  tbody tr:last-child td{border-bottom:none}
  tr.fail td{background:#2a1717}
  .ok{color:var(--ok)} .bad{color:var(--bad)} .dim{color:var(--dim)} .acc{color:var(--accent)}
  .mono{font-family:Consolas,monospace}
  .empty{color:var(--dim);padding:14px;text-align:center}
  h3{font-size:13px;margin:16px 0 8px;color:var(--dim)}
  .bar{height:6px;background:#22303c;border-radius:3px;overflow:hidden;margin-top:5px}
  .bar i{display:block;height:100%;background:var(--accent)}
</style></head>
<body>
<header>
  <h1>屏幕插件状态面板</h1>
  <span class="pill" id="conn">连接中…</span>
  <span class="pill" id="upd">-</span>
  <span class="pill" id="pid">pid -</span>
  <span class="pill" id="helper">helper ?</span>
  <span class="pill" id="guard">权限 ?</span>
</header>
<main>
  <div class="grid">
    <div class="card"><h2>调用总数</h2><div class="big" id="total">0</div><div class="kv"><span>成功</span><b class="ok" id="okc">0</b></div><div class="kv"><span>失败</span><b class="bad" id="failc">0</b></div></div>
    <div class="card"><h2>成功率</h2><div class="big" id="rate">-</div><div class="bar"><i id="ratebar" style="width:0%"></i></div></div>
    <div class="card"><h2>后端分布</h2><div id="byvia" class="dim">-</div><div style="font-size:11px;color:var(--dim);margin-top:6px">cdp / uia / native / click</div></div>
    <div class="card"><h2>耗时分布</h2><div id="msb" class="dim">-</div></div>
    <div class="card"><h2>Helper</h2><div class="kv"><span>状态</span><b id="hstate">-</b></div><div class="kv"><span>最后命令</span><b id="hcmd">-</b></div><div class="kv"><span>耗时</span><b id="hms">-</b></div></div>
  </div>

  <h3>正在进行 <span class="dim" id="flycount"></span></h3>
  <table><thead><tr><th>开始</th><th>类型</th><th>名称</th><th>参数</th></tr></thead><tbody id="inflight"><tr><td colspan="4" class="empty">空闲</td></tr></tbody></table>

  <h3>最近调用（新的在上，最多 60 条）</h3>
  <table><thead><tr><th>时间</th><th>类型</th><th>名称</th><th>耗时</th><th>结果</th><th>后端</th><th>参数 / 错误</th></tr></thead><tbody id="recent"><tr><td colspan="7" class="empty">等待插件调用工具…</td></tr></tbody></table>

  <h3>工具调用次数</h3>
  <table><thead><tr><th>工具</th><th>次数</th></tr></thead><tbody id="byname"><tr><td colspan="2" class="empty">-</td></tr></tbody></table>
</main>
<script>
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const fmt = (iso) => { if (!iso) return '-'; const d = new Date(iso); return d.toLocaleTimeString('zh-CN', {hour12:false}) + '.' + String(d.getMilliseconds()).padStart(3,'0'); };
const fmtMs = (ms) => ms == null ? '-' : (ms < 1000 ? ms + 'ms' : (ms/1000).toFixed(2) + 's');

async function tick() {
  try {
    const r = await fetch('/api/state', { cache: 'no-store' });
    const s = await r.json();
    document.getElementById('conn').textContent = '已连接';
    document.getElementById('conn').className = 'pill on';
    document.getElementById('upd').textContent = '更新 ' + fmt(s.updatedAt);
    document.getElementById('pid').textContent = 'pid ' + (s.pid || '-');

    const h = s.helper || {};
    const hp = document.getElementById('helper');
    hp.textContent = 'helper ' + (h.online === true ? '在线' : h.online === false ? '离线' : '?');
    hp.className = 'pill ' + (h.online === true ? 'on' : h.online === false ? 'off' : '');
    document.getElementById('hstate').textContent = h.online === true ? '在线' : (h.online === false ? '离线' : '未知');
    document.getElementById('hcmd').textContent = h.lastCmd || '-';
    document.getElementById('hms').textContent = fmtMs(h.lastMs);

    const g = s.guard || {};
    const gp = document.getElementById('guard');
    gp.textContent = '权限 ' + (g.killSwitch ? '急停' : (g.auth || '未授权'));
    gp.className = 'pill ' + (g.killSwitch ? 'off' : (g.auth === 'granted' ? 'on' : ''));

    const st = s.stats || {};
    document.getElementById('total').textContent = st.total || 0;
    document.getElementById('okc').textContent = st.ok || 0;
    document.getElementById('failc').textContent = st.fail || 0;
    const rate = st.total ? Math.round((st.ok / st.total) * 100) : null;
    document.getElementById('rate').textContent = rate == null ? '-' : rate + '%';
    document.getElementById('ratebar').style.width = (rate || 0) + '%';

    document.getElementById('byvia').innerHTML = Object.keys(st.byVia || {}).length
      ? Object.entries(st.byVia).map(([k,v]) => '<span class="acc">' + esc(k) + '</span> ×' + v).join(' &nbsp; ')
      : '-';
    document.getElementById('msb').innerHTML = Object.keys(st.msBuckets || {}).length
      ? Object.entries(st.msBuckets).map(([k,v]) => esc(k) + ' <b>' + v + '</b>').join(' &nbsp; ')
      : '-';

    const inf = s.inFlight || [];
    document.getElementById('flycount').textContent = inf.length ? '(' + inf.length + ')' : '';
    document.getElementById('inflight').innerHTML = inf.length
      ? inf.map(x => '<tr><td>' + fmt(x.startedAt) + '</td><td>' + esc(x.kind) + '</td><td class="acc">' + esc(x.name) + '</td><td class="dim mono">' + esc(JSON.stringify(x.args || {})) + '</td></tr>').join('')
      : '<tr><td colspan="4" class="empty">空闲</td></tr>';

    const rec = s.recent || [];
    document.getElementById('recent').innerHTML = rec.length
      ? rec.map(x => '<tr class="' + (x.ok ? '' : 'fail') + '"><td class="mono">' + fmt(x.at) + '</td><td>' + esc(x.kind) + '</td><td class="acc">' + esc(x.name) + '</td><td>' + fmtMs(x.ms) + '</td><td class="' + (x.ok ? 'ok' : 'bad') + '">' + (x.ok ? '✓' : '✗') + '</td><td>' + esc(x.via || '-') + '</td><td class="dim mono">' + esc(x.err || (x.args ? JSON.stringify(x.args) : '')) + '</td></tr>').join('')
      : '<tr><td colspan="7" class="empty">等待插件调用工具…</td></tr>';

    const bn = Object.entries(st.byName || {}).sort((a,b) => b[1]-a[1]);
    document.getElementById('byname').innerHTML = bn.length
      ? bn.map(([k,v]) => '<tr><td class="acc">' + esc(k) + '</td><td>' + v + '</td></tr>').join('')
      : '<tr><td colspan="2" class="empty">-</td></tr>';
  } catch (e) {
    const c = document.getElementById('conn');
    c.textContent = '断开（插件未上报 / 服务已停）';
    c.className = 'pill off';
  }
}
tick(); setInterval(tick, 1000);
</script>
</body></html>`;

const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const json = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };
  try {
    if (url.pathname === '/' || url.pathname === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(PAGE);
    }
    if (url.pathname === '/api/state') {
      const s = readJson(stateFile, null);
      if (!s) return json(200, { updatedAt: null, pid: null, stats: {}, inFlight: [], recent: [], helper: {}, guard: {}, note: '还没有状态快照（插件尚未调用任何工具）', dir: DIR });
      return json(200, s);
    }
    if (url.pathname === '/api/events') {
      const limit = Math.max(1, Math.min(500, Number(url.searchParams.get('limit') || 60)));
      return json(200, { dir: DIR, events: tailEvents(limit) });
    }
    if (url.pathname === '/api/ping') return json(200, { ok: true, dir: DIR, at: new Date().toISOString() });
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found');
  } catch (e) {
    json(500, { ok: false, error: String(e.message || e) });
  }
});

let listenIdx = 0;
function listenNext() {
  const port = PORT_CANDIDATES[listenIdx];
  if (port == null) {
    console.error(`[status-server] 所有候选端口都被占用/保留（${PORT_CANDIDATES.join(',')}）。`);
    console.error('  9224 常见原因：落在 Windows 保留段 9211-9310 → EACCES。查：netsh int ipv4 show excludedportrange protocol=tcp');
    process.exit(1);
  }
  const onError = (e) => {
    const code = e && e.code;
    if (code === 'EACCES' || code === 'EADDRINUSE') {
      console.warn(`[status-server] 端口 ${port} 不可用（${code}），换下一个`);
      server.removeListener('error', onError);
      listenIdx++;
      listenNext();
    } else {
      console.error('[status-server] 启动失败: ' + (e && e.message || e));
      process.exit(1);
    }
  };
  server.once('error', onError);
  server.listen(port, '127.0.0.1', () => {
    server.removeListener('error', onError);
    const url = `http://127.0.0.1:${port}/`;
    console.log(`[status-server] ${url}  (state: ${stateFile})`);
    if (!NO_OPEN) execFile('cmd', ['/c', 'start', '', url], { windowsHide: true }, () => { });
  });
}
listenNext();
