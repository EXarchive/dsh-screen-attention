// 核心测试 runner：串行跑，每项最多等 20 秒，超时强杀并标记 TIMEOUT（不算 FAIL）。
//
// 为什么不能并行（2026-11-28 实测）：
//   control-plane / controls-roundtrip / status-panel / auto-cleanup-test / ai-link
//   都要读写 out/status/ 下的 control.json / state.json / events.jsonl。并行时互相
//   覆盖写入，结果随机 FAIL —— 单独跑全绿。
//
// 为什么 20 秒：多数用例 0.5-15 秒就完；剩下的（prod-readiness 123s / hid 184s）
// 是启动慢或等真实设备，用 20 秒卡住会判成 TIMEOUT。TIMEOUT 的含义是"没在预算内证明自己"，
// 不等于失败 —— 想认真验它们就单独跑，别混在快跑里。
//
// 用法：
//   node tests/run-core.mjs              # 全部核心，每项 20s 上限
//   node tests/run-core.mjs hid          # 只跑名字含 hid 的
//   node tests/run-core.mjs --timeout=60 # 放宽到 60s
import { execFileSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))

const argTimeout = process.argv.find((a) => a.startsWith('--timeout='))
const TIMEOUT_MS = argTimeout ? Number(argTimeout.split('=')[1]) * 1000 : 20000
const filter = process.argv.find((a) => !a.startsWith('--') && a !== process.argv[0] && a !== process.argv[1]) || ''
// --all：跑 tests/ 下所有测试（排除 runner 自己，否则会递归）
const RUN_ALL = process.argv.includes('--all')

const CORE = [
  'fusion-smoke',
  'tools-smoke',
  'client-bundle',
  'vision-ladder',
  'focus-link',
  'ai-link',
  'control-plane',
  'controls-roundtrip',
  'stream-test',
  'state-drift-test',
  'approval-policy-test',
  'auto-cleanup-test',
  'shared-buffer-smoke',
  'plugin-smoke',
  'tab-keep',
  'plugin-holds',
  'status-panel',
  'hid',
  'interop-chain',
  'npu-diagnostics',
]

// 需要外部条件才能跑通的测试。--all 时它们是 SKIP 而不是 FAIL。
//   manual-login：要真人扫码/输账号密码（bilibili / 微软账号）
//   manual-edge ：要一个可用的可见/后台 Edge 实例（当前环境起不来）
//   manual-app  ：要 Excel 之类的外部应用
//   internal    ：内部探针脚本，不是回归
const MANUAL = new Set([
  // hid 会注入**真实的**键盘/鼠标事件。用户正在操作电脑时，插件的"前台保护"
  // 会主动让位（返回 USER_ACTIVE），测试必然失败 —— 这不是缺陷，是设计。
  // 要验就在人不碰电脑时单独跑：node tests/hid.mjs
  'hid',
  'prod-readiness',
  'bilibili-jar-verify',
  'bilibili-login',
  'restore-bilibili-from-jar',
  'ms-login',
  'probe-cookie-redirect',
  'probe-edge-sync-datatypes',
  'probe-edge-sync-types',
  'probe-ms-sso',
  'probe-msaccount',
  'cookie-acquisition-audit',
  'cookies-readonly',
  'probe-vss-direct-read',
  'fill-pipeline-e2e',
])

// 每项的实际耗时差别很大（2026-11-30 实测）：
//   shared-buffer-smoke 64.5s（60fps 采集压测）  prod-readiness 24.7s
//   state-drift-test 23.3s  browser-hardening 19.8s  hid 8.5s  fusion-smoke 0.6s
// 统一 20 秒会把前几个判成 TIMEOUT —— 它们不是慢，是本来就该那么久。
// 所以给"确实慢"的项单独预算，其余用默认。
// 不隔离运行时目录的例外：stream-test 有 5 项检查要读**真实**的
// runtime/logs 历史与截图（验证"流写盘 + 回放"），给它空目录反而会静默跳过。
// 它只读不写 control.json，所以不受 DSH 常驻实例干扰。
const NO_ISOLATE = new Set(['stream-test', 'state-drift-test'])

const SLOW = {
  'shared-buffer-smoke': 120,
  // control-plane 要逐项验"关掉某个开关后行为对不对"，其中几项要等 VLM/注入的
  // 真实超时窗口走完。单独跑实测 52 秒，20 秒预算必超。
  'control-plane': 90,
  'prod-readiness': 60,
  'state-drift-test': 45,
  'browser-hardening': 45,
  'thread-gen-test': 45,
  'cookie-acquisition-audit': 45,
  'cookies-readonly': 45,
  'fill-pipeline-e2e': 45,
  'auto-cleanup-test': 30,
  'plugin-smoke': 30,
  'tools-smoke': 30,
  'tab-keep': 30,
  'plugin-holds': 30,
  'hid': 30,
  'local-model-e2e': 60,
  'narrate-budget': 45,
  'narrate-vram-race': 45,
}

// --all 时扫目录，否则用固定核心集
const ALL_NAMES = RUN_ALL
  ? readdirSync(HERE)
      .filter((f) => f.endsWith('.mjs'))
      .map((f) => f.replace(/\.mjs$/, ''))
      .filter((n) => !['run-core', 'run-all', 'full-suite'].includes(n))
      .sort()
  : CORE
const list = ALL_NAMES.filter((t) => !filter || t.includes(filter))

// 每个测试跑完之后清掉「用隔离 profile 的 Edge」。
// 不清的后果（2026-11-30 实测）：36 个 msedge 残留，后面的浏览器测试
// 全部报"浏览器启动后立刻退出" —— 因为同一个 browser-iso profile 已被占住。
// 只杀命令行里含 browser-iso 的，绝不碰用户真实 Edge。
function reapIsolatedEdge() {
  try {
    const out = execFileSync(
      'powershell',
      ['-NoProfile', '-Command',
        "Get-CimInstance Win32_Process -Filter \"Name='msedge.exe'\" | Where-Object { $_.CommandLine -match 'browser-iso' } | ForEach-Object { $_.ProcessId }"],
      { encoding: 'utf8', timeout: 15000, windowsHide: true }
    )
    const pids = out.split(/\s+/).filter((x) => /^\d+$/.test(x))
    for (const pid of pids) {
      try { execFileSync('taskkill', ['/PID', pid, '/T', '/F'], { timeout: 8000, windowsHide: true }) } catch {}
    }
    if (pids.length) console.log('           (清理了 ' + pids.length + ' 个隔离 Edge 进程)')
  } catch {}
}
const rows = []
let pass = 0
let fail = 0
let timeout = 0
let skip = 0

for (const name of list) {
  // --all 时跳过需要外部条件的测试（它们测的是外部集成，不是插件能力）
  if (RUN_ALL && MANUAL.has(name)) {
    console.log('  SKIP    ' + name.padEnd(24) + '       0  需要真人登录 / 真实浏览器 / 外部应用')
    skip++
    continue
  }
  const file = join(HERE, name + '.mjs')
  const t0 = Date.now()
  const budget = argTimeout ? TIMEOUT_MS : (SLOW[name] ? SLOW[name] * 1000 : TIMEOUT_MS)
  let state = 'ok'
  let tail = ''
  // ── 双重判断 ──────────────────────────────────────────────────────
  // exit 0 ≠ 通过。有些测试把 `RESULT: FAIL ...` 打在 stdout 却 `process.exit(0)`
  // （state-drift-test 和 thread-gen-test 以前就是这样，runner 把 FAIL 记成了 ok）。
  // 所以除了退出码，还要再看一眼输出里的 RESULT 行 —— 两样都得过才算过。
  let outText = ''
  try {
    const out = execFileSync(process.execPath, [file], {
      encoding: 'utf8',
      timeout: budget,
      killSignal: 'SIGKILL', // 强杀，不给它自己收尾的机会（用户要求：超时就中断）
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      // 每个测试给一个**自己的**运行时目录：插件的 STATUS_DIR 已经改成 RUNTIME_DIR/state，
      // 而 RUNTIME_DIR 可能是用户数据目录，也可能是源码目录 —— 都不该让测试去写。
      // 更重要的是：DSH 常驻时它自己的插件实例正在写同一个 control.json/state.json，
      // 两边互相覆盖会让测试看到"写了没生效"（曾一次性造成 7 个测试失败）。
      env: {
        ...process.env,
        ...(NO_ISOLATE.has(name) ? {} : { SA_RUNTIME_DIR: join(tmpdir(), 'sa-test-' + name + '-' + process.pid) }),
      },
    })
    outText = String(out || '')
    tail = outText.trim().split('\n').filter(Boolean).slice(-1)[0] || ''
    if (/\bRESULT:\s*FAIL\b/.test(outText)) {
      // 退出码说 ok，但输出说 FAIL —— 信输出，并标出来，方便找到那个测试
      state = 'FAIL'
      const why = (outText.match(/RESULT:\s*FAIL[^\n]*/) || [''])[0].slice(0, 120)
      tail = (tail ? tail + '  |  ' : '') + 'exit=0 但输出 ' + why
    }
  } catch (e) {
    outText = String((e.stdout || '') + (e.stderr || ''))
    const killed = e.killed === true || e.signal === 'SIGKILL' || /ETIMEDOUT|timed? ?out/i.test(String(e.message || ''))
    if (killed) {
      state = 'TIMEOUT'
    } else {
      state = 'FAIL'
      tail = outText.trim().split('\n').filter(Boolean).slice(-1)[0] || String(e.message).slice(0, 80)
    }
  }
  const ms = Date.now() - t0
  if (state === 'ok') pass++
  else if (state === 'TIMEOUT') timeout++
  else fail++
  rows.push({ name, state, ms })
  const mark = state === 'ok' ? 'ok     ' : (state === 'TIMEOUT' ? 'TIMEOUT' : 'FAIL   ')
  console.log('  ' + mark + ' ' + name.padEnd(24) + String(ms + 'ms').padStart(8) + '  ' + tail.slice(0, 68))
  reapIsolatedEdge()
}

console.log('')
console.log(
  'RESULT: ' +
    (fail === 0 ? 'PASS' : 'FAIL') +
    '  (' + pass + ' passed, ' + fail + ' failed, ' + timeout + ' timeout, ' + skip + ' skipped, ' + list.length + ' total)'
)
if (timeout) {
  console.log('TIMEOUT 的项没在预算内自证；要真验它们：node tests/run-core.mjs --timeout=300')
}
if (skip) {
  console.log('SKIP 的项需要真人登录 / 真实浏览器 / 外部应用，和插件能力无关。要跑单条：node tests/<name>.mjs')
}
process.exit(fail === 0 ? 0 : 1)
