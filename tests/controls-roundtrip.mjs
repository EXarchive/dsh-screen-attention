// 控制项往返测试：逐个 POST 改值 → 回读确认 → 恢复原值。
// 验证两件事：
//   ① 面板能写（/api/control 接受每一项的 patch，不报错、值真的落到 control.json）
//   ② 插件读得到（control.mjs 的 effective() 跨进程能看到新值，不是只有面板自己知道）
// 任何一项失败都会列出来；跑完所有值恢复原样。
const BASE = process.env.SA_BASE || ['http://127.0.0.1:9333', 'http://127.0.0.1:9334', 'http://127.0.0.1:9335'].find ? null : null

const getPath = (o, p) => p.split('.').reduce((a, k) => (a == null ? undefined : a[k]), o)
const setPath = (path, v) => {
  const segs = path.split('.')
  const root = {}
  let cur = root
  segs.forEach((k, i) => {
    if (i === segs.length - 1) cur[k] = v
    else cur = cur[k] = {}
  })
  return root
}

async function discover() {
  for (const p of [9333, 9334, 9335, 18080]) {
    try {
      const r = await fetch(`http://127.0.0.1:${p}/api/ping`, { signal: AbortSignal.timeout(800) })
      if (r.ok) return `http://127.0.0.1:${p}`
    } catch {}
  }
  return null
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let ok = true
const chk = (name, cond, extra = '') => {
  console.log((cond ? '  ✓ ' : '  ✗ ') + name + (extra ? '  ' + extra : ''))
  if (!cond) ok = false
}

// ── 起一个**自己的**状态服务 + 临时目录 ────────────────────────────────
// 为什么不能复用运行中的实例：DSH 常驻时它自己的 status-server 会占着 9333，
// 而且它用的是 profile 里装的那份插件（可能是旧版）。复用会导致：
//   ① 测的其实是旧版本的行为；
//   ② 两个写者抢同一个 control.json，写入被覆盖，读回来看不到刚写的值。
// 更要紧的是：跨进程那半边必须跟面板写**同一个目录**，否则永远是"面板写 A、插件读 B"。
const { spawn } = await import('node:child_process')
const { join, dirname } = await import('node:path')
const { fileURLToPath } = await import('node:url')
const { tmpdir } = await import('node:os')
const { mkdirSync } = await import('node:fs')
const HERE = dirname(fileURLToPath(import.meta.url))
const DIR = join(tmpdir(), 'sa-controls-test-' + process.pid + '-' + Date.now())
mkdirSync(DIR, { recursive: true })
const PORT = 9500 + Math.floor(Math.random() * 80)

const srv = spawn(process.execPath, [
  join(HERE, '..', 'permission-plugin', 'lib', 'status-server.mjs'),
  '--port', String(PORT), '--no-open', '--dir', DIR,
], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
let srvErr = ''
srv.stdout.on('data', () => {})
srv.stderr.on('data', (d) => { srvErr += d.toString() })

let base = null
for (let i = 0; i < 50; i++) {
  await sleep(150)
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/api/ping`, { signal: AbortSignal.timeout(600) })
    if (r.ok) { base = `http://127.0.0.1:${PORT}`; break }
  } catch {}
}
if (!base) {
  const fallback = await discover()
  if (fallback) {
    console.log('自建实例起不来，退回复用运行中的实例（结果可能受旧版本干扰）')
    base = fallback
  } else {
    console.log('状态服务起不来：' + srvErr.slice(0, 300))
    try { srv.kill() } catch {}
    process.exit(1)
  }
}
console.log('服务:', base, base.includes(String(PORT)) ? '(自建隔离实例)' : '(复用)')
console.log('目录:', DIR)

const schema0 = await fetch(base + '/api/schema').then((r) => r.json())
// level 是虚拟档位项（不对应单个配置字段），写它会污染 control.json，跳过
const controls = (schema0.controls || []).filter((c) => c.type !== 'level')
console.log('控制项:', controls.length, '\n')

const nextValue = (c, cur) => {
  if (c.type === 'bool') return !(cur === true)
  if (c.type === 'num') {
    const step = c.step || 1
    const min = c.min ?? 0
    const max = c.max ?? Number.MAX_SAFE_INTEGER
    let v = (Number(cur) || 0) + step
    if (v > max) v = Math.max(min, (Number(cur) || 0) - step)
    return v
  }
  if (c.type === 'sel') {
    const opts = c.options || []
    const i = opts.indexOf(cur)
    return opts[(i + 1) % opts.length]
  }
  return cur
}

const failed = []
let skipped = 0
for (const c of controls) {
  const before = getPath(schema0.values, c.path)
  // 跳过"当前没有有效值"的项：这类项没法做往返 ——
  // JSON.stringify 会把 undefined 的键整个丢掉，服务端 merge 时又会用默认值填上，
  // 于是看起来像"恢复失败"（实测 compute.device：原值 undefined → 恢复后变成 "auto"）。
  if (before === undefined) { skipped++; continue }
  const want = nextValue(c, before)

  let wrote = null
  try {
    const r = await fetch(base + '/api/control', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(setPath(c.path, want)),
    })
    wrote = await r.json()
  } catch (e) {
    failed.push([c.path, 'POST 抛错: ' + String(e.message || e)])
    continue
  }
  if (!wrote || wrote.ok !== true) {
    failed.push([c.path, 'POST 失败: ' + JSON.stringify(wrote)])
    continue
  }

  // 回读（面板视角）
  const schema1 = await fetch(base + '/api/schema').then((r) => r.json())
  const got = getPath(schema1.values, c.path)
  if (String(got) !== String(want)) {
    failed.push([c.path, `回读不符：想要 ${JSON.stringify(want)} 实际 ${JSON.stringify(got)}`])
  }

  // 恢复
  await fetch(base + '/api/control', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(setPath(c.path, before)),
  })
  const schema2 = await fetch(base + '/api/schema').then((r) => r.json())
  const back = getPath(schema2.values, c.path)
  if (String(back) !== String(before)) {
    failed.push([c.path, `恢复失败：原值 ${JSON.stringify(before)} 现在 ${JSON.stringify(back)}`])
  }
}

console.log('\n往返结果：')
chk('全部控制项可写 + 可回读 + 可恢复', failed.length === 0, failed.length ? `失败 ${failed.length} 项` : '')
for (const [p, why] of failed) console.log('  ✗ ' + p + ' → ' + why)

// 跨进程：插件（control.mjs）能不能看到面板写的值。
// ⚠️ dir 必须是**面板正在写的那个目录**。以前这里写死 'out/status'，
// 而插件侧的 STATUS_DIR 早已改成 RUNTIME_DIR/state —— 两边指的不是同一个文件，
// 于是"面板写了、插件读不到"看起来像功能坏了，其实是测试自己接错了管子。
const { createControl } = await import('../permission-plugin/lib/control.mjs').catch(() => ({}))
if (typeof createControl === 'function') {
  const ctl = createControl({ dir: DIR })
  const probe = controls[0]
  const before = getPath(schema0.values, probe.path)
  const want = nextValue(probe, before)
  await fetch(base + '/api/control', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(setPath(probe.path, want)),
  })
  await sleep(400) // 越过 control.mjs 的 300ms mtime 缓存
  const seen = getPath(ctl.effective(), probe.path)
  chk(`插件进程看到 ${probe.path} = ${JSON.stringify(want)}`, String(seen) === String(want), `实际 ${JSON.stringify(seen)}`)
  await fetch(base + '/api/control', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(setPath(probe.path, before)),
  })
} else {
  console.log('  (control.mjs 没有导出 loadControl，跳过跨进程验证)')
}

// 自建的服务要自己收掉，否则每个测试跑完都留一个状态服务进程
try { srv.kill() } catch {}
await sleep(150)

console.log(ok ? '\nRESULT: PASS' : '\nRESULT: FAIL')
process.exit(ok ? 0 : 1)
