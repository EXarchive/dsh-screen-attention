// 探针：DirectML 到底能不能看到 NPU？
// DML 的 adapter 枚举走 DXGI。NPU（Intel AI Boost）在 ComputeAccelerator 类，
// 但 DXGI 是否暴露它取决于驱动是否实现了 DX12 compute 接口。
// 这个探针同时用两套口径看：
//   1) Win32_VideoController（DXGI 类适配器）
//   2) PnP ComputeAccelerator（NPU 类设备）
// 结论只作诊断，不写任何文件。
import { execFileSync } from 'node:child_process'

const ps = (cmd) => {
  try {
    return execFileSync('powershell', ['-NoProfile', '-Command', cmd], { encoding: 'utf8', timeout: 30000 }).trim()
  } catch (e) {
    return 'ERR: ' + String((e && e.message) || e).slice(0, 100)
  }
}

console.log('=== 1) DXGI 适配器（DirectML 可见的设备）===')
console.log(ps(`Get-CimInstance Win32_VideoController | Select-Object -ExpandProperty Name`) || '(none)')

console.log('')
console.log('=== 2) ComputeAccelerator（NPU 类设备）===')
console.log(ps(`Get-PnpDevice -Class ComputeAccelerator -ErrorAction SilentlyContinue | ForEach-Object { "$($_.Status) | $($_.FriendlyName)" }`) || '(none)')

console.log('')
console.log('=== 3) DXGI 枚举的另一种口径（dxdiag 快照里的 Display Devices）===')
console.log(ps(`(Get-CimInstance Win32_VideoController | Measure-Object).Count`) + ' 个显示适配器')

console.log('')
console.log('=== 4) onnxruntime 当前可用 EP ===')
const ort = await import('../permission-plugin/local-exam/core/input/helper.mjs')
try {
  const p = await ort.call('profile', {}, 30000)
  const env = (p && p.env) || {}
  console.log('providers =', JSON.stringify(env.providers))
  console.log('backend   =', env.backend, ' requested =', env.requested, ' epName =', env.epName, ' npuOk =', env.npuOk)
} catch (e) {
  console.log('profile 失败:', String((e && e.message) || e).slice(0, 120))
}
process.exit(0)
