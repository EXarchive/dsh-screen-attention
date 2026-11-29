// 全仓库扫：还有谁在引用已删除的工具名。
// 排除 CHANGELOG（历史记录不改）和其它运行时目录。
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const DEAD = [
  'saperm_vlm',
  'saperm_vision',
  'saperm_see',
  'saperm_glance',
  'saperm_recognize',
  'saperm_status',
  'saperm_observe_task_stop',
]
const SKIP = new Set(['node_modules', '.git', 'vendor', 'bin', 'obj', 'out', 'sa-view'])
const EXTS = /\.(mjs|js|cjs|json|md|ps1)$/
// saperm_vision_stream 是**存在**的工具，名字恰好包含 saperm_vision —— 必须排除，
// 否则每次扫都会报一堆假阳性。同理 saperm_observe_task 包含 saperm_observe。
const LIVE_PREFIXES = ['saperm_vision_stream', 'saperm_frames', 'saperm_observe_task']

const hits = []
const walk = (dir, depth = 0) => {
  if (depth > 6) return
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const e of entries) {
    if (SKIP.has(e.name)) continue
    const p = join(dir, e.name)
    if (e.isDirectory()) { walk(p, depth + 1); continue }
    if (!EXTS.test(e.name)) continue
    if (p.includes('CHANGELOG')) continue
    let txt = ''
    try { txt = readFileSync(p, 'utf8') } catch { continue }
    for (const d of DEAD) {
      // 只算"当成工具名在用"的出现：带引号、或紧跟 (
      const patterns = [`'${d}'`, `"${d}"`, `${d}(`, `saperm_${''}${d.slice(7)}`]
      if (patterns.some((pat) => txt.includes(pat)) && txt.includes(d)) {
        // 再排除纯注释/对照表里的提及
        const lines = txt.split('\n')
        const liveLines = lines.filter(
          (ln) =>
            ln.includes(d) &&
            !/^\s*\/\//.test(ln) &&
            !/对照表|已删除|已并入|~~/.test(ln) &&
            !LIVE_PREFIXES.some((live) => ln.includes(live) && live !== d)
        )
        if (liveLines.length) hits.push({ file: p, dead: d, count: liveLines.length, sample: liveLines[0].trim().slice(0, 90) })
      }
    }
  }
}
walk('.')

console.log('')
if (!hits.length) {
  console.log('没有活跃引用（全是注释/对照表说明）')
} else {
  console.log('活跃引用 ' + hits.length + ' 处：')
  for (const h of hits.slice(0, 15)) {
    console.log('  ' + h.file + '  [' + h.dead + ' ×' + h.count + ']')
    console.log('      ' + h.sample)
  }
}
