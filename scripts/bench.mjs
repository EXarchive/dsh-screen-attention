// 性能基准：常用操作在 cpu / gpu 两种设备下的耗时。
// 每个操作跑 N 次取中位数（首轮单独标注，因为含冷启动）。
// 只读 + 本地计算，不改任何配置。
import { call } from '../permission-plugin/local-exam/core/input/helper.mjs'

const N = Number(process.argv[2] || 3)
const mode = process.argv[3] || 'gpu'
process.env.SA_ONNX_DEVICE = mode

const ops = [
  { name: 'preflight', cmd: 'profile', args: {}, timeoutMs: 60000, note: '能力探测（缓存后）' },
  { name: 'screenshot', cmd: 'screenshot', args: {}, timeoutMs: 60000, note: '全屏抓帧' },
  { name: 'ocr', cmd: 'ocr', args: { full: false, maxTexts: 20 }, timeoutMs: 600000, note: 'PaddleOCR 全屏' },
  { name: 'detect', cmd: 'detect', args: {}, timeoutMs: 600000, note: 'YOLOv8n 检测' },
  { name: 'uia', cmd: 'uia', args: {}, timeoutMs: 60000, note: 'UIA 树扫描' },
  { name: 'animeface', cmd: 'animeface', args: { maxFaces: 3 }, timeoutMs: 600000, note: '动漫脸检测' },
]

const median = (a) => {
  const s = [...a].sort((x, y) => x - y)
  const m = Math.floor(s.length / 2)
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2)
}

const rows = []
for (const op of ops) {
  const times = []
  let firstMs = null
  let err = null
  for (let i = 0; i < N; i++) {
    const t0 = Date.now()
    try {
      await call(op.cmd, op.args, { timeoutMs: op.timeoutMs })
      const ms = Date.now() - t0
      if (i === 0) firstMs = ms
      times.push(ms)
    } catch (e) {
      err = String((e && e.message) || e).slice(0, 80)
      break
    }
  }
  rows.push({
    op: op.name,
    note: op.note,
    first: firstMs,
    median: times.length ? median(times) : null,
    all: times.join('/'),
    err,
  })
}

console.log('\n=== 性能基准  device=' + mode + '  每项 ' + N + ' 次 ===')
console.log('操作'.padEnd(12) + '中位数'.padStart(9) + '  首轮'.padStart(9) + '  全部(ms)'.padStart(20) + '  说明')
for (const r of rows) {
  if (r.err) { console.log(r.op.padEnd(12) + ' 失败: ' + r.err); continue }
  console.log(
    String(r.op).padEnd(12) +
    (String(r.median) + 'ms').padStart(9) +
    (String(r.first) + 'ms').padStart(9) +
    ('  ' + r.all).padStart(20) +
    '  ' + r.note
  )
}
process.exit(0)
