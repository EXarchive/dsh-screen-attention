// 多帧 zstd 解压：会话文件是追加写的，每个 zstd 帧独立。
// node 的 zstdDecompressSync 默认只解第一帧，所以要按魔数 28 B5 2F FD 自己切。
import fs from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

export function decompressAll(buf) {
  const starts = []
  let i = 0
  while (i < buf.length - 3) {
    const at = buf.indexOf(MAGIC, i)
    if (at < 0) break
    starts.push(at)
    i = at + 4
  }
  if (!starts.length) throw new Error('没有找到 zstd 帧')
  const out = []
  for (let k = 0; k < starts.length; k++) {
    const from = starts[k]
    const to = k + 1 < starts.length ? starts[k + 1] : buf.length
    const frame = buf.subarray(from, to)
    try {
      out.push(zstdDecompressSync(frame))
    } catch {
      // 尾部截断帧（还在写）之类，跳过
    }
  }
  return Buffer.concat(out)
}

if (process.argv[2]) {
  const buf = fs.readFileSync(process.argv[2])
  const all = decompressAll(buf)
  const lines = all.toString('utf8').split('\n').filter(Boolean)
  console.log('解压后字节:', all.length, ' 行数:', lines.length)
  for (let i = 0; i < Math.min(3, lines.length); i++) {
    try {
      const ev = JSON.parse(lines[i])
      console.log('[' + i + '] ' + Object.keys(ev).join(',') + '  ' + JSON.stringify(ev).slice(0, 200))
    } catch { console.log('[' + i + '] parse fail') }
  }
}
