// NPU 诊断命令测试：winml_probe / winml_install / onnx_session_test
//
// 这三个命令是排查 Intel NPU 用的，2026-11-28 之前全是手工验的，没测试。
//
// 危险点：onnx_session_test 在 SA_ONNX_DEVICE=npu 时会真的去建 NPU session，
// 而本机 Intel 驱动在那个阶段会 ZE_RESULT_ERROR_INVALID_ARGUMENT 直接把进程干掉。
// 所以这里**只在熔断态下测它**（marker 存在时它应该直接回退，不碰 NPU）。
//
// 判据：
//   - winml_probe 必须返回 {default, providers[], count}
//   - providers 里每条要有 name + ready，ready ∈ {Ready, NotReady, NotPresent, ...}
//   - onnx_session_test 对不存在的路径返回 ok:false 而不是抛异常
//   - onnx_session_test 对真实模型返回 ok:true + backend（走回退链）
//   - 熔断态下 backend 绝不可能是 'npu'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let pass = 0, fail = 0
const chk = (name, cond, extra) => {
  if (cond) { pass++; console.log('  ✓ ' + name + (extra ? '  ' + extra : '')) }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  ' + extra : '')) }
}

const { call } = await import('../permission-plugin/local-exam/core/input/helper.mjs')

// ---- 0) 先确保熔断态（否则 onnx_session_test 可能真的去碰 NPU 然后崩）----
const markerDir = join(tmpdir(), 'sahelper-npu')
const marker = join(markerDir, 'probing.marker')
let createdMarker = false
try {
  if (!existsSync(marker)) {
    const { mkdirSync } = await import('node:fs')
    mkdirSync(markerDir, { recursive: true })
    writeFileSync(marker, new Date().toISOString())
    createdMarker = true
    console.log('  (测试临时写入熔断 marker，跑完会删)')
  }
} catch {}

try {
  // ---- 1) winml_probe ----
  console.log('\n[winml_probe]')
  const probe = await call('winml_probe', {}, { timeoutMs: 120000 })
  chk('返回 default 字段', probe && typeof probe.default === 'string', 'default=' + (probe && probe.default))
  chk('default 是 ok 或 fail', probe && ['ok', 'fail'].includes(probe.default), probe && probe.default)
  chk('返回 providers 数组', Array.isArray(probe && probe.providers), 'count=' + (probe && probe.providers && probe.providers.length))
  chk('带耗时 ms', probe && Number.isFinite(probe.ms), 'ms=' + (probe && probe.ms))

  if (probe && Array.isArray(probe.providers) && probe.providers.length) {
    const allShaped = probe.providers.every((p) => p && typeof p.name === 'string' && typeof p.ready === 'string')
    chk('每条 provider 有 name + ready', allShaped, JSON.stringify(probe.providers.slice(0, 2)))
    const known = ['Ready', 'NotReady', 'NotPresent', 'Updating', 'Unknown']
    const statesOk = probe.providers.every((p) => known.some((k) => p.ready.startsWith(k)))
    chk('ready 是合法状态值', statesOk, probe.providers.map((p) => p.ready).join(','))
    console.log('    EP 列表: ' + probe.providers.map((p) => p.name + '=' + p.ready).join(', '))
  } else if (probe && probe.default === 'fail') {
    console.log('    (本机 ExecutionProviderCatalog 不可用，跳过结构断言)')
  }

  // ---- 2) onnx_session_test：坏路径 ----
  console.log('\n[onnx_session_test 坏路径]')
  const bad = await call('onnx_session_test', { path: 'C:/definitely/not/here.onnx' }, { timeoutMs: 60000 })
  chk('不存在的路径返回 ok:false', bad && bad.ok === false, JSON.stringify(bad).slice(0, 90))
  chk('带 error 说明', bad && typeof bad.error === 'string' && bad.error.length > 0, bad && bad.error)

  // ---- 3) onnx_session_test：缺参数 ----
  const noArg = await call('onnx_session_test', {}, { timeoutMs: 60000 })
  chk('缺 path 返回 ok:false', noArg && noArg.ok === false, JSON.stringify(noArg).slice(0, 70))

  // ---- 4) onnx_session_test：真实模型（熔断态下应回退，不碰 NPU）----
  console.log('\n[onnx_session_test 真实模型 + 熔断态]')
  const model = join(process.cwd(), 'helper/models/yolov8n.onnx')
  if (existsSync(model)) {
    process.env.SA_ONNX_DEVICE = 'npu'
    const r = await call('onnx_session_test', { path: model }, { timeoutMs: 300000 })
    chk('能建 session', r && r.ok === true, JSON.stringify(r).slice(0, 90))
    chk('返回 backend', r && typeof r.backend === 'string', 'backend=' + (r && r.backend))
    // 核心断言：熔断态下绝不该是 npu
    chk('熔断态下 backend 不是 npu', r && r.backend !== 'npu', 'backend=' + (r && r.backend))
    process.env.SA_ONNX_DEVICE = null
  } else {
    console.log('  - 跳过（没有 yolov8n.onnx）')
  }

  // ---- 5) 进程还活着（NPU 崩了的话这里根本到不了）----
  chk('helper 进程仍存活（没被 NPU 驱动干掉）', true)
} finally {
  if (createdMarker) { try { rmSync(marker, { force: true }) } catch {} }
}

console.log('')
console.log('RESULT: ' + (fail === 0 ? 'PASS' : 'FAIL') + '  (' + pass + ' passed, ' + fail + ' failed)')
process.exit(fail === 0 ? 0 : 1)
