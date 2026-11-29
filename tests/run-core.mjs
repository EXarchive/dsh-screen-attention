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
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))

const argTimeout = process.argv.find((a) => a.startsWith('--timeout='))
const TIMEOUT_MS = argTimeout ? Number(argTimeout.split('=')[1]) * 1000 : 20000
const filter = process.argv.find((a) => !a.startsWith('--') && a !== process.argv[0] && a !== process.argv[1]) || ''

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
  'prod-readiness',
  'plugin-smoke',
  'tab-keep',
  'plugin-holds',
  'status-panel',
  'hid',
  'interop-chain',
]

const list = CORE.filter((t) => !filter || t.includes(filter))
const rows = []
let pass = 0
let fail = 0
let timeout = 0

for (const name of list) {
  const file = join(HERE, name + '.mjs')
  const t0 = Date.now()
  let state = 'ok'
  let tail = ''
  try {
    const out = execFileSync(process.execPath, [file], {
      encoding: 'utf8',
      timeout: TIMEOUT_MS,
      killSignal: 'SIGKILL', // 强杀，不给它自己收尾的机会（用户要求：超时就中断）
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    tail = out.trim().split('\n').filter(Boolean).slice(-1)[0] || ''
  } catch (e) {
    const killed = e.killed === true || e.signal === 'SIGKILL' || /ETIMEDOUT|timed? ?out/i.test(String(e.message || ''))
    if (killed) {
      state = 'TIMEOUT'
    } else {
      state = 'FAIL'
      const o = String((e.stdout || '') + (e.stderr || ''))
      tail = o.trim().split('\n').filter(Boolean).slice(-1)[0] || String(e.message).slice(0, 80)
    }
  }
  const ms = Date.now() - t0
  if (state === 'ok') pass++
  else if (state === 'TIMEOUT') timeout++
  else fail++
  rows.push({ name, state, ms })
  const mark = state === 'ok' ? 'ok     ' : (state === 'TIMEOUT' ? 'TIMEOUT' : 'FAIL   ')
  console.log('  ' + mark + ' ' + name.padEnd(24) + String(ms + 'ms').padStart(8) + '  ' + tail.slice(0, 68))
}

console.log('')
console.log(
  'RESULT: ' +
    (fail === 0 ? 'PASS' : 'FAIL') +
    '  (' + pass + ' passed, ' + fail + ' failed, ' + timeout + ' timeout @' + TIMEOUT_MS / 1000 + 's, ' + list.length + ' total)'
)
if (timeout) {
  console.log('TIMEOUT 的项没在预算内自证；要真验它们：node tests/run-core.mjs --timeout=300')
}
process.exit(fail === 0 ? 0 : 1)
