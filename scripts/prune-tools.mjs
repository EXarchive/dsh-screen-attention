import fs from 'node:fs'

const p = 'permission-plugin/lib/index.js'
const lines = fs.readFileSync(p, 'utf8').split('\n')

const targets = process.argv.slice(2)
if (targets.length === 0) {
  console.log('usage: node prune-tools.mjs <toolName> [...]')
  process.exit(1)
}

const removed = []
for (const name of targets) {
  const idx = lines.findIndex((l) => l.includes(`name: '${name}'`))
  if (idx < 0) {
    removed.push(`${name}:NOTFOUND`)
    continue
  }
  // 向上找 register({ 起始行
  let start = idx
  while (start > 0 && !/register\(\{\s*$/.test(lines[start])) start--
  // 向下做括号匹配找结束行
  let depth = 0
  let end = start
  for (let i = start; i < lines.length; i++) {
    for (const ch of lines[i]) {
      if (ch === '{') depth++
      else if (ch === '}') depth--
    }
    if (depth === 0 && i > start) {
      end = i
      break
    }
  }
  lines.splice(start, end - start + 1)
  removed.push(`${name}:L${start + 1}-${end + 1}`)
}

fs.writeFileSync(p, lines.join('\n'))
console.log('removed:', JSON.stringify(removed))
console.log('remaining lines:', lines.length)
