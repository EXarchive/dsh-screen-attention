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
import { readFileSync, existsSync, mkdirSync, writeFileSync, renameSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { execFile } from 'node:child_process';
// 复用插件侧的默认值：以前面板自己抄了一份 DEFAULT_CONTROLS，两份会漂（审计项 H2）
import { DEFAULT_CONTROLS } from './control.mjs';

// ── 控制项定义（唯一真源，Node 端）──────────────────────────────────
// PAGE 里的内嵌 UI 也有一份同名定义（历史遗留，给 iframe 版用的）；
// 但**新界面（lib/client.js）只认这个**——通过 /api/schema 拿，
// 两边不各抄一份（抄了必然漂，审计 H2 就是查这个）。
const CTL_SCHEMA = [
  // 性能：三个 bool 其实是同一条降级链，用档位滑块表达才看得懂。
  // levels 里 set 的字段直接写进配置（turbo / localModel.*），UI 不再单独列这三项。
  { path: 'perf', type: 'level', label: '性能档位',
    desc: '要不要花 10 秒让本地模型看懂画面。极速只截图+OCR（最快最省）；完整允许 VLM（最准）。',
    levels: [
      { value: 0, name: '极速', sub: '只截图 + OCR，零 VLM', set: { turbo: true, 'localModel.enabled': true, 'localModel.maxSpeed': true } },
      { value: 1, name: '快速', sub: '关 VLM，其他照常', set: { turbo: false, 'localModel.enabled': true, 'localModel.maxSpeed': true } },
      { value: 2, name: '完整', sub: '允许 VLM 理解画面', set: { turbo: false, 'localModel.enabled': true, 'localModel.maxSpeed': false } },
    ] },

  { path: 'narrate.beforeAction', type: 'bool', label: '操作前先讲一句',
    desc: '每次点击/输入/拖拽之前，先用语音说清「即将做什么、点在哪个坐标或哪个控件」。默认开：这是发现问题最便宜的方式——它说错的那一刻你就知道要拦。',
    hint: '关闭后操作仍会执行，只是不再预告。' },
  { path: 'narrate.autoOnAction', type: 'bool', label: '操作时自动开实时讲解',
    desc: '一开始操作就自动启动持续讲解（每 6 秒用 VLM 讲一次画面）。开销明显：会持续占 GPU 和 token，只在需要旁白/录屏时打开。',
    hint: '关着的时候需要讲解就手动调 saperm_narrate。' },
  { path: 'compute.device', type: 'sel', label: '模型运算设备',
    desc: 'ONNX 推理跑在哪。auto=有 GPU 就用 GPU，逐帧识别快 5-10 倍；cpu=兼容性最好但慢；gpu=强制 GPU（本机没有会明确报错而不是悄悄降级）；npu 需要额外的 OpenVINO/QNN 包。改动后下一次推理生效（helper 会重启）。',
    options: ['auto', 'cpu', 'gpu', 'npu'] },
  { path: 'vision.budgetTokensPerMin', type: 'num', label: '视觉流 token 预算',
    desc: '每分钟最多为「持续看图」花多少图片 token。用完就自动缩图降级，不会突然中断。', min: 0, max: 60000, step: 500, unit: 'tok/min' },
  { path: 'vision.intervalMs', type: 'num', label: '采样间隔',
    desc: '多久抓一次屏幕。800ms 适合盯动画/进度条，5000ms 以上适合看长文档；静止画面会自动跳过不花 token。', min: 800, max: 60000, step: 100, unit: 'ms' },
  { path: 'vision.frames', type: 'num', label: '每次拼帧数',
    desc: '一次发几张帧拼成网格图。看图 token 不随张数线性涨，所以宁可多留一帧——漏掉变化的那一帧才是真贵。', min: 1, max: 12, step: 1, unit: '帧' },
  { path: 'vision.quality', type: 'sel', label: '图片清晰度',
    desc: '单帧分辨率与 token 的折中：low≈242 / standard≈370 / high≈590 / ultra≈820 token。验收细节（数字、细小控件）至少用 high。',
    options: ['low', 'standard', 'high', 'ultra'] },
  { path: 'vision.onlyChanges', type: 'bool', label: '静默跳过静止画面',
    desc: '画面没变就不发图。关掉后会按采样间隔一直发同一张，纯烧 token。', },

  { path: 'inject.enabled', type: 'bool', label: '允许插件主动发消息',
    desc: '允许我把「看到的变化」「答题结果」这类事件塞进当前会话。关掉后只能等你来问。' },
  { path: 'inject.wake', type: 'bool', label: '注入时打断当前回合',
    desc: '开：事件一到立刻打断我在做的事。关：排队等我这一轮结束再送达（更礼貌，但慢）。' },

  { path: 'input.uia', type: 'bool', label: 'UIA 后台点击',
    desc: '通过无障碍接口直接触发按钮，鼠标不动、窗口不用在前台。缺点：部分应用（Electron/WinUI）暴露了控件却不响应，试了没反应就用原生鼠标。' },
  { path: 'input.native', type: 'bool', label: '原生鼠标 (SendInput)',
    desc: '最通用的软件注入。会被游戏、远程桌面、严格 Raw Input 应用和反作弊直接过滤掉。' },
  { path: 'input.driver', type: 'bool', label: '虚拟 HID 硬件设备',
    desc: '在设备管理器里建出真实键鼠，注入走硬件层，和真人操作在系统看来一样。需要装驱动，失败会自动回退到原生鼠标。' },

  { path: 'overlay.enabled', type: 'bool', label: '屏幕浮窗',
    desc: '在屏幕上开一个小窗显示我正在看什么。不影响你的操作，可以用它验证我有没有看错地方。' },
  { path: 'overlay.focusBox', type: 'bool', label: '浮窗里画焦点框',
    desc: '把当前注意力区域用红框标出来。配合浮窗用，单开没意义。' },

  { path: 'guard.requireIdleMs', type: 'num', label: '抢输入前的空闲门槛',
    desc: '你要这么久没碰键鼠，我才允许自动动鼠标。设太小会和你抢鼠标——正在用电脑时至少 1500ms。', min: 0, max: 10000, step: 100, unit: 'ms' },
];

const HERE = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const PORT = Number(argOf('--port', process.env.SA_STATUS_PORT || 9333));
// 与插件侧 STATUS_DIR 保持一致。正常情况下 index.js spawn 时会显式传 --dir，
// 这里的默认值只是**独立启动**（手动 `node status-server.mjs`）时的兜底。
// 兜底也按同一套规则推：用户数据目录优先，老位置（仓库根 out/status）其次。
function defaultDir() {
  if (process.env.SA_RUNTIME_DIR) return join(process.env.SA_RUNTIME_DIR, 'state')
  const userState = join(homedir(), '.dsh', 'screen-attention', 'state')
  const legacyState = join(HERE, '..', '..', 'out', 'status')
  try { if (existsSync(userState)) return userState } catch {}
  try { if (existsSync(legacyState)) return legacyState } catch {}
  return userState
}
const DIR = argOf('--dir', defaultDir());
const NO_OPEN = argv.includes('--no-open');
// 端口候选：9224 曾撞上 Windows 保留段（9211-9310 → EACCES），所以默认 9333 并自动顺延。
// 查保留段：netsh int ipv4 show excludedportrange protocol=tcp
const PORT_CANDIDATES = [PORT, 9333, 9334, 9335, 18080, 28080, 38080].filter((p, i, a) => p > 0 && a.indexOf(p) === i);

const readJson = (f, d) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return d; } };
const stateFile = join(DIR, 'state.json');
const eventsFile = join(DIR, 'events.jsonl');
const CONTROL_FILE = join(DIR, 'control.json');

// 控制面默认值来自 control.mjs（唯一来源）
const deepMerge = (base, patch) => {
  const out = Array.isArray(base) ? [...base] : { ...(base || {}) };
  for (const [k, v] of Object.entries(patch || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v)) out[k] = deepMerge(out[k] && typeof out[k] === 'object' ? out[k] : {}, v);
    else out[k] = v;
  }
  return out;
};
const readControl = () => deepMerge(DEFAULT_CONTROLS, readJson(CONTROL_FILE, {}));
function writeControl(patch, { replace = false } = {}) {
  // replace=true 用于"恢复默认值"：整体覆盖而不是深合并，
  // 否则用户加过的未知键会留下来，"恢复默认"就不干净。
  const next = replace ? { ...(patch || {}) } : deepMerge(readControl(), patch || {});
  next.version = Number(next.version) || 1;
  next.updatedAt = new Date().toISOString();
  mkdirSync(DIR, { recursive: true });
  const tmp = CONTROL_FILE + '.tmp';
  writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
  renameSync(tmp, CONTROL_FILE);
  return next;
}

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
  .ctlgrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:9px 22px}
  .ctlrow{display:flex;align-items:center;gap:8px;font-size:12px}
  .ctlrow>span:first-of-type{flex:1;color:var(--dim)}
  .ctlrow input[type=checkbox]{width:15px;height:15px;accent-color:var(--accent);cursor:pointer}
  .ctlrow input[type=number],.ctlrow select{background:#0f1419;color:var(--fg);border:1px solid var(--line);border-radius:5px;padding:2px 6px;font-size:12px}
  .ctlrow button{background:#22303c;color:var(--fg);border:1px solid var(--line);border-radius:5px;padding:2px 9px;cursor:pointer;font-size:12px}
  .ctlrow button:hover{background:#2d3d4c}
  .ctlrow b{min-width:34px;text-align:right}
</style></head>
<body>
<header>
  <h1>屏幕插件状态面板</h1>
  <span class="pill" id="conn">连接中…</span>
  <span class="pill" id="upd">-</span>
  <span class="pill" id="pid">pid -</span>
  <span class="pill" id="since">插件加载于 -</span>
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

  <h3>控制 <span class="dim">（改动立即写入 control.json，插件 300ms 内读到）</span></h3>
  <div class="card" style="margin-bottom:14px">
    <div id="ctl" class="ctlgrid"></div>
    <div class="dim" id="ctlstatus" style="margin-top:9px;font-size:12px">-</div>
    <div class="dim" id="ctleff" style="margin-top:5px;font-size:12px">插件实际读到：等待插件上报…</div>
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
    // 插件加载时间：用来判断"我改的代码到底跑没跑"（文件改了但进程没重载，最容易误判）
    const sinceEl = document.getElementById('since');
    if (s.startedAt) {
      const mins = Math.round((Date.now() - new Date(s.startedAt).getTime()) / 60000);
      sinceEl.textContent = '插件加载于 ' + new Date(s.startedAt).toLocaleTimeString('zh-CN', { hour12: false }) + '（' + mins + ' 分钟前）';
      sinceEl.className = 'pill' + (mins > 30 ? ' off' : '');
    }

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
    // 插件视角的开关（不是文件内容）：用来回答"我点的开关到底有没有被插件读到"
    const eff = g.control;
    const effEl = document.getElementById('ctleff');
    effEl.textContent = eff
      ? '插件实际读到：turbo=' + (eff.turbo ? '开' : '关')
        + ' · 本地模型=' + (eff.localModel && eff.localModel.enabled ? '开' : '关')
        + (eff.localModel && eff.localModel.maxSpeed ? '(跳过VLM)' : '')
        + ' · 视觉预算=' + (eff.vision ? eff.vision.budgetTokensPerMin : '?') + '/分'
        + ' · 注入=' + (eff.inject && eff.inject.enabled ? '开' : '关') + (eff.inject && eff.inject.wake ? '(唤醒)' : '')
        + ' · 浮窗=' + (eff.overlay && eff.overlay.enabled ? '开' : '关')
        + (eff.updatedAt ? ' · 配置时间 ' + new Date(eff.updatedAt).toLocaleTimeString('zh-CN') : '')
      : '插件实际读到：等待上报（若插件已加载超过 10 分钟仍未出现，说明运行的是不支持控制面的旧版本，重启 dsh 即可）';
    // 虚拟 HID（设备管理器里的键鼠）：panel 上要能一眼看出"到底建起来没有"
    const hidg = g.hid;
    if (hidg) {
      effEl.textContent += hidg.ready
        ? ' · 虚拟HID=就绪（' + (hidg.keyboard || '?') + ' / ' + (hidg.mouse || '?') + '）'
        : ' · 虚拟HID=未就绪' + (hidg.error ? '（' + String(hidg.error).slice(0, 40) + '）' : '');
    }
    effEl.className = eff ? 'dim' : 'dim';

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
// ── 控制面 UI（数据驱动：加开关只改 CTL_SCHEMA） ─────────────────────
const CTL_SCHEMA = [
  // 性能：三个 bool 其实是同一条降级链，用档位滑块表达才看得懂。
  // levels 里 set 的字段直接写进配置（turbo / localModel.*），UI 不再单独列这三项。
  { path: 'perf', type: 'level', label: '性能档位',
    desc: '要不要花 10 秒让本地模型看懂画面。极速只截图+OCR（最快最省）；完整允许 VLM（最准）。',
    levels: [
      { value: 0, name: '极速', sub: '只截图 + OCR，零 VLM', set: { turbo: true, 'localModel.enabled': true, 'localModel.maxSpeed': true } },
      { value: 1, name: '快速', sub: '关 VLM，其他照常', set: { turbo: false, 'localModel.enabled': true, 'localModel.maxSpeed': true } },
      { value: 2, name: '完整', sub: '允许 VLM 理解画面', set: { turbo: false, 'localModel.enabled': true, 'localModel.maxSpeed': false } },
    ] },

  { path: 'narrate.beforeAction', type: 'bool', label: '操作前先讲一句',
    desc: '每次点击/输入/拖拽之前，先用语音说清「即将做什么、点在哪个坐标或哪个控件」。默认开：这是发现问题最便宜的方式——它说错的那一刻你就知道要拦。',
    hint: '关闭后操作仍会执行，只是不再预告。' },
  { path: 'narrate.autoOnAction', type: 'bool', label: '操作时自动开实时讲解',
    desc: '一开始操作就自动启动持续讲解（每 6 秒用 VLM 讲一次画面）。开销明显：会持续占 GPU 和 token，只在需要旁白/录屏时打开。',
    hint: '关着的时候需要讲解就手动调 saperm_narrate。' },
  { path: 'compute.device', type: 'sel', label: '模型运算设备',
    desc: 'ONNX 推理跑在哪。auto=有 GPU 就用 GPU，逐帧识别快 5-10 倍；cpu=兼容性最好但慢；gpu=强制 GPU（本机没有会明确报错而不是悄悄降级）；npu 需要额外的 OpenVINO/QNN 包。改动后下一次推理生效（helper 会重启）。',
    options: ['auto', 'cpu', 'gpu', 'npu'] },
  { path: 'vision.budgetTokensPerMin', type: 'num', label: '视觉流 token 预算',
    desc: '每分钟最多为「持续看图」花多少图片 token。用完就自动缩图降级，不会突然中断。', min: 0, max: 60000, step: 500, unit: 'tok/min' },
  { path: 'vision.intervalMs', type: 'num', label: '采样间隔',
    desc: '多久抓一次屏幕。800ms 适合盯动画/进度条，5000ms 以上适合看长文档；静止画面会自动跳过不花 token。', min: 800, max: 60000, step: 100, unit: 'ms' },
  { path: 'vision.frames', type: 'num', label: '每次拼帧数',
    desc: '一次发几张帧拼成网格图。看图 token 不随张数线性涨，所以宁可多留一帧——漏掉变化的那一帧才是真贵。', min: 1, max: 12, step: 1, unit: '帧' },
  { path: 'vision.quality', type: 'sel', label: '图片清晰度',
    desc: '单帧分辨率与 token 的折中：low≈242 / standard≈370 / high≈590 / ultra≈820 token。验收细节（数字、细小控件）至少用 high。',
    options: ['low', 'standard', 'high', 'ultra'] },
  { path: 'vision.onlyChanges', type: 'bool', label: '静默跳过静止画面',
    desc: '画面没变就不发图。关掉后会按采样间隔一直发同一张，纯烧 token。', },

  { path: 'inject.enabled', type: 'bool', label: '允许插件主动发消息',
    desc: '允许我把「看到的变化」「答题结果」这类事件塞进当前会话。关掉后只能等你来问。' },
  { path: 'inject.wake', type: 'bool', label: '注入时打断当前回合',
    desc: '开：事件一到立刻打断我在做的事。关：排队等我这一轮结束再送达（更礼貌，但慢）。' },

  { path: 'input.uia', type: 'bool', label: 'UIA 后台点击',
    desc: '通过无障碍接口直接触发按钮，鼠标不动、窗口不用在前台。缺点：部分应用（Electron/WinUI）暴露了控件却不响应，试了没反应就用原生鼠标。' },
  { path: 'input.native', type: 'bool', label: '原生鼠标 (SendInput)',
    desc: '最通用的软件注入。会被游戏、远程桌面、严格 Raw Input 应用和反作弊直接过滤掉。' },
  { path: 'input.driver', type: 'bool', label: '虚拟 HID 硬件设备',
    desc: '在设备管理器里建出真实键鼠，注入走硬件层，和真人操作在系统看来一样。需要装驱动，失败会自动回退到原生鼠标。' },

  { path: 'overlay.enabled', type: 'bool', label: '屏幕浮窗',
    desc: '在屏幕上开一个小窗显示我正在看什么。不影响你的操作，可以用它验证我有没有看错地方。' },
  { path: 'overlay.focusBox', type: 'bool', label: '浮窗里画焦点框',
    desc: '把当前注意力区域用红框标出来。配合浮窗用，单开没意义。' },

  { path: 'guard.requireIdleMs', type: 'num', label: '抢输入前的空闲门槛',
    desc: '你要这么久没碰键鼠，我才允许自动动鼠标。设太小会和你抢鼠标——正在用电脑时至少 1500ms。', min: 0, max: 10000, step: 100, unit: 'ms' },
];
const getPath = (o, p) => p.split('.').reduce((a, k) => (a == null ? undefined : a[k]), o);
const setPath = (o, p, v) => { const ks = p.split('.'); let t = o; for (let i = 0; i < ks.length - 1; i++) { t[ks[i]] = t[ks[i]] || {}; t = t[ks[i]]; } t[ks[ks.length - 1]] = v; };
const mkLabel = (t) => { const s = document.createElement('span'); s.textContent = t; return s; };

async function loadControls() {
  try {
    const c = await (await fetch('/api/control', { cache: 'no-store' })).json();
    renderControls(c);
  } catch { document.getElementById('ctlstatus').textContent = '控制面读取失败（服务端未就绪）'; }
}

function renderControls(c) {
  const box = document.getElementById('ctl');
  if (!box) return;
  box.innerHTML = '';
  for (const s of CTL_SCHEMA) {
    const v = getPath(c, s.path);
    const row = document.createElement('div');
    row.className = 'ctlrow';
    if (s.type === 'bool') {
      const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = !!v;
      // 关键：给控件一个 accessible name。Chromium 不会把兄弟 <span> 当 label，
      // 不加 aria-label 的话 UIA 里这个 checkbox 的 name 是空的，
      // 自动化只能靠"标签旁路"猜——根上补上，人和工具都受益
      cb.setAttribute('aria-label', s.label);
      cb.onchange = () => saveCtl(s.path, cb.checked);
      const badge = document.createElement('b'); badge.textContent = v ? '开' : '关'; badge.className = v ? 'ok' : 'dim';
      row.append(cb, mkLabel(s.label), badge);
    } else if (s.type === 'num') {
      const n = document.createElement('input'); n.type = 'number'; n.value = v; n.min = s.min; n.max = s.max; n.step = s.step;
      const btn = document.createElement('button'); btn.textContent = '设'; btn.onclick = () => saveCtl(s.path, Number(n.value));
      row.append(mkLabel(s.label + (s.path === 'vision.budgetTokensPerMin' ? '（0=不限）' : '')), n, btn);
    } else if (s.type === 'level') {
      // 档位：一个下拉选整套字段（levels[i].set 一次写多个配置项）。
      // 之前没有这个分支，perf 会掉进下面的 else，对 undefined 迭代 → 整个控制区报"读取失败"。
      const sel = document.createElement('select');
      sel.setAttribute('aria-label', s.label);
      const curIdx = (s.levels || []).findIndex((l) => Object.entries(l.set || {}).every(([k, want]) => getPath(c, k) === want));
      for (const lv of s.levels || []) {
        const op = document.createElement('option');
        op.value = String(lv.value);
        op.textContent = lv.name + (lv.sub ? ' · ' + lv.sub : '');
        if (lv.value === (s.levels[curIdx] || {}).value) op.selected = true;
        sel.append(op);
      }
      sel.onchange = () => saveLevel(s, Number(sel.value));
      row.append(mkLabel(s.label), sel);
    } else {
      const sel = document.createElement('select');
      for (const o of s.options) { const op = document.createElement('option'); op.value = o; op.textContent = o; if (o === v) op.selected = true; sel.append(op); }
      sel.onchange = () => saveCtl(s.path, sel.value);
      row.append(mkLabel(s.label), sel);
    }
    box.append(row);
  }
  const st = document.getElementById('ctlstatus');
  st.textContent = '配置更新于 ' + (c.updatedAt ? new Date(c.updatedAt).toLocaleString('zh-CN') : '默认值')
    + (c.turbo ? ' · turbo 生效中：视觉流不限 token、跳过本地 VLM、注入即时唤醒' : '');
}

async function saveCtl(path, value) {
  try {
    const patch = {}; setPath(patch, path, value);
    const r = await fetch('/api/control', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch) });
    const j = await r.json();
    if (j.ok) renderControls(j.control);
    else document.getElementById('ctlstatus').textContent = '保存失败: ' + (j.error || '');
  } catch (e) {
    document.getElementById('ctlstatus').textContent = '保存失败: ' + String(e.message || e);
  }
}

// 档位保存：一次把 levels[i].set 里的多个字段合并进一个 patch
async function saveLevel(s, idx) {
  try {
    const lv = (s.levels || [])[idx];
    if (!lv || !lv.set) return;
    const patch = {};
    for (const [k, want] of Object.entries(lv.set)) setPath(patch, k, want);
    const r = await fetch('/api/control', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch) });
    const j = await r.json();
    if (j.ok) renderControls(j.control);
    else document.getElementById('ctlstatus').textContent = '保存失败: ' + (j.error || '');
  } catch (e) {
    document.getElementById('ctlstatus').textContent = '保存失败: ' + String(e.message || e);
  }
}

tick(); setInterval(tick, 1000); loadControls();
</script>
</body></html>`;

const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const json = (code, obj) => {
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    // 浏览器半身（lib/client.js）挂在 DSH 页面里，跨端口 fetch 本服务需要 CORS。
    // 只放行本机来源：DSH web GUI 换端口时自动跟着变，外部站点一律不放。
    'access-control-allow-origin': (() => {
      try {
        const o = req.headers.origin || ''
        return /^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(o) ? o : 'http://127.0.0.1:3080'
      } catch { return 'http://127.0.0.1:3080' }
    })(),
    'access-control-allow-headers': 'content-type',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    vary: 'origin',
  })
  res.end(JSON.stringify(obj))
}
  try {
    // CORS 预检：浏览器半身在 DSH 页面里 POST /api/control 前会先发 OPTIONS
    if (req.method === 'OPTIONS') { json(204, {}); return }
    // SSE：状态变化即时推送。面板之前靠 4 秒轮询，动作做完要等最多 4 秒才看到。
    // 1.5s 心跳足够（状态文件更新频率本来就不高），客户端断线自动重连。
    if (url.pathname === '/api/stream') {
      const origin = (() => {
        try {
          const o = req.headers.origin || ''
          return /^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(o) ? o : 'http://127.0.0.1:3080'
        } catch { return 'http://127.0.0.1:3080' }
      })()
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
        'access-control-allow-origin': origin,
        vary: 'origin',
      })
      const push = () => {
        try {
          const st = readJson(stateFile, null) || {}
          const ctl = readControl()
          res.write('data: ' + JSON.stringify({ state: st, values: ctl }) + '\n\n')
        } catch (e) {
          try { res.write('event: error\ndata: ' + JSON.stringify({ error: String(e.message || e) }) + '\n\n') } catch { }
        }
      }
      push()
      const iv = setInterval(push, 1500)
      const stop = () => { clearInterval(iv); try { res.end() } catch { } }
      req.on('close', stop)
      req.on('error', stop)
      return
    }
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
    if (url.pathname === '/api/control') {
      if (req.method === 'GET') return json(200, readControl());
      if (req.method === 'POST') {
        let body = '';
        req.on('data', (ch) => { body += ch; if (body.length > 64 * 1024) req.destroy(); });
        req.on('end', () => {
          let patch = {};
          try { patch = body ? JSON.parse(body) : {}; } catch { return json(400, { ok: false, error: 'bad-json' }); }
          try { return json(200, { ok: true, control: writeControl(patch) }); }
          catch (e) { return json(500, { ok: false, error: String(e.message || e) }); }
        });
        return;
      }
      return json(405, { ok: false, error: 'method-not-allowed' });
    }
    // 恢复默认值：面板上的"恢复默认"按钮。
    // 用整体覆盖而不是深合并——深合并会留下用户加过的未知键，恢复默认就该回到干净状态。
    if (url.pathname === '/api/control/reset') {
      if (req.method !== 'POST') return json(405, { ok: false, error: 'method-not-allowed' });
      try {
        writeControl({ ...DEFAULT_CONTROLS, updatedAt: new Date().toISOString() }, { replace: true });
        return json(200, { ok: true, control: readControl() });
      } catch (e) {
        return json(500, { ok: false, error: String(e.message || e) });
      }
    }
    // 导出整份控制配置。用途：换机器、备份、把一套调好的参数带给别人。
    // 带 kind/version 是为了将来配置结构变了能识别旧文件，而不是硬套进去把面板搞崩。
    if (url.pathname === '/api/control/export') {
      try {
        const cur = readControl();
        return json(200, {
          ok: true,
          kind: 'dsh-screen-attention/control',
          version: 1,
          exportedAt: new Date().toISOString(),
          control: cur,
        });
      } catch (e) { return json(500, { ok: false, error: String(e.message || e) }); }
    }
    // 导入控制配置。默认 **merge**（只覆盖给出的键，保留本机其它设置）；
    // 传 replace:true 或 ?replace=1 才是整份替换（换机器时用）。
    if (url.pathname === '/api/control/import' && req.method === 'POST') {
      let body = '';
      req.on('data', (ch) => { body += ch; if (body.length > 256 * 1024) req.destroy(); });
      req.on('end', () => {
        let parsed;
        try { parsed = body ? JSON.parse(body) : {}; } catch { return json(400, { ok: false, error: 'bad-json' }); }
        // 接受三种形状：export 原样（带 control 包裹）、{ control: {...} }、直接一个对象
        const patch = (parsed && parsed.control && typeof parsed.control === 'object') ? parsed.control : parsed;
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
          return json(400, { ok: false, error: '需要 { control: {...} } 或直接一个对象' });
        }
        const replace = parsed.replace === true || url.searchParams.get('replace') === '1';
        try {
          const written = writeControl(patch, { replace });
          return json(200, { ok: true, mode: replace ? 'replace' : 'merge', control: written });
        } catch (e) { return json(500, { ok: false, error: String(e.message || e) }); }
      });
      return;
    }
    if (url.pathname === '/api/ping') return json(200, { ok: true, dir: DIR, at: new Date().toISOString() });
    // 控制项 schema + 当前值：浏览器半身（lib/client.js）靠它渲染表单，
    // 两边不各抄一份定义（抄了必然漂，审计 H2 就是查这个）。
    if (url.pathname === '/api/schema') {
      const cur = readControl();
      return json(200, { ok: true, controls: CTL_SCHEMA, values: cur, updatedAt: cur.updatedAt || null });
    }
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

// 幂等启动（顶层，ES module 支持 top-level await）：
// 候选端口上如果已经有**我们自己**的实例（/api/ping 回报同一个 state 目录），直接复用并退出。
// 以前端口被自己旧实例占住会被当成 EADDRINUSE 换下一个端口，结果堆出 9333/9334/9335…
// 好几个面板、各自写同一份 state.json（2026-11-26 实测）。
const existing = await (async () => {
  for (const p of PORT_CANDIDATES) {
    try {
      const r = await fetch(`http://127.0.0.1:${p}/api/ping`, { signal: AbortSignal.timeout(600) });
      if (!r.ok) continue;
      const j = await r.json();
      if (j && j.ok && j.dir === DIR) return { port: p, url: `http://127.0.0.1:${p}/` };
    } catch { }
  }
  return null;
})();
if (existing && !process.env.SA_STATUS_FORCE) {
  console.log(`[status-server] 已有实例在跑：${existing.url}（不重复启动；强起用 SA_STATUS_FORCE=1）`);
  process.exit(0);
}
listenNext();
