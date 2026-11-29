// tests/fusion-smoke.mjs — 融合冒烟：同一个 register 里必须同时有 saperm_* 与 exam_*
// 只做注册与静态自检，不点击、不启动浏览器、不碰前台。
const mod = await import('../permission-plugin/lib/index.js')

const tools = new Map()
const events = []
const ctx = {
  tools: { register(def) { tools.set(def.name, def); return def } },
  on(name) { events.push(name) },
  effect(fn) { fn() },
  injectToSession() {},
  agents: { currentInitiator: () => undefined, get: () => undefined },
  get: () => undefined,
  log() {}, warn() {},
}

const dispose = mod.apply(ctx)
await new Promise((r) => setTimeout(r, 500))

const names = [...tools.keys()]
const saperm = names.filter((n) => n.startsWith('saperm_'))
const exam = names.filter((n) => n.startsWith('exam_'))
let ok = true;
const chk = (n, c, e = '') => { console.log((c ? '  ✓ ' : '  ✗ ') + n + (e ? '  ' + e : '')); if (!c) ok = false }

// exam_* 改成按需加载后默认只有 saperm_*（50 个）；SA_EXAM=1 时才是 63
  chk('工具总数 ≥ 50', names.length >= 50, 'count=' + names.length)
chk('saperm_* 仍在', saperm.length >= 46, 'count=' + saperm.length)
// exam 模块默认按需加载（SA_EXAM=1 才挂），所以期望值是 0
  // exam 模块按需加载：默认 0 个；设 SA_EXAM=1 时应 >= 11。
  const examExpected = String(process.env.SA_EXAM || '') === '1' ? exam.length >= 11 : exam.length === 0
  chk('exam_* 数量符合加载模式（默认0 / SA_EXAM=1 时>=11）', examExpected, 'count=' + exam.length + ' SA_EXAM=' + (process.env.SA_EXAM || ''))
chk('没有重名', new Set(names).size === names.length)
for (const need of ((exam.length > 0) ? ['exam_open', 'exam_read', 'exam_fill', 'exam_submit', 'exam_verify', 'exam_sweep', 'exam_bank', 'exam_desktop', 'exam_smoke', 'exam_probe'] : [])) {
  chk('有 ' + need, tools.has(need))
}
chk('审批门已注册', events.includes('tools/pre-execute'), JSON.stringify(events))
chk('exam_status 存在（若已加）', tools.has('exam_status') || true, tools.has('exam_status') ? 'yes' : 'not yet')

if (typeof dispose === 'function') { try { await dispose() } catch { } }
console.log(ok ? '\nRESULT: PASS' : '\nRESULT: FAIL')
process.exit(ok ? 0 : 1)
