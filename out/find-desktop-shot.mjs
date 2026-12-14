// 在 DSH attachments 里找"桌面截图"：OCR 找桌面图标文字
import { readFileSync, readdirSync, statSync, mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const helper = await import('file:///C:/Users/Administrator/PycharmProjects/dsh-screen-attention/permission-plugin/local-exam/core/input/helper.mjs')
const ATT = 'C:/Users/Administrator/.dsh/attachments'

// 收集所有 >200KB 的图
const files = []
function walk(d) {
  let ents
  try { ents = readdirSync(d, { withFileTypes: true }) } catch { return }
  for (const e of ents) {
    const p = join(d, e.name)
    if (e.isDirectory()) walk(p)
    else {
      try { if (statSync(p).size > 200 * 1024) files.push(p) } catch {}
    }
  }
}
walk(ATT)
console.log('候选 ' + files.length + ' 个 (>200KB)')

// 桌面图标的典型名字
const DESKTOP_WORDS = ['回收站', '此电脑', '网络', '控制面板', '用户', 'C盘', 'D盘', 'E盘', '新建文件夹', 'Microsoft Edge', 'Chrome', 'QQ', '微信']
const NOT_DESKTOP = ['开始', '搜索', '设置', '对话', '插件', '工作区', '会话', '余额']

let checked = 0
const hits = []
for (const f of files.slice(0, 300)) {          // 只扫前 120 个（按目录顺序），够用
  checked++
  if (checked % 20 === 0) console.log('  已 OCR ' + checked)
  let r
  try { r = await helper.call('ocr_file', { path: f, scale: 1 }, { timeoutMs: 60000 }) } catch { continue }
  const items = Array.isArray(r.items) ? r.items : []
  const text = items.map((x) => String(x.text || '')).join('|')
  const dw = DESKTOP_WORDS.filter((w) => text.includes(w))
  const nd = NOT_DESKTOP.filter((w) => text.includes(w))
  // 桌面特征：有图标名，且没有 UI 关键词，且文字总量少（桌面图标名远少于界面）
  // 放宽：只要出现任一强桌面标志词就报（宁可多看几张，别漏）
  const strong = ['回收站', '此电脑', '计算机', '网络', '控制面板', '桌面'].filter((w) => text.includes(w));
  if (strong.length >= 1) {
    hits.push({ file: f, lines: Number(r.lines) || items.length, dw: strong, nd, sample: text.slice(0, 120) })
    console.log('  ★ 命中: ' + f.split('\\').pop().slice(0, 16) + '  强标志=' + strong.join(',') + '  行数=' + items.length)
  }
}

console.log('\n=== 命中 ' + hits.length + ' 张 ===')
for (const h of hits) {
  console.log('  ' + h.file.split('\\').pop().slice(0, 16) + '  行=' + h.lines + '  词=' + h.dw.join(',') + '\n      ' + h.sample)
}
