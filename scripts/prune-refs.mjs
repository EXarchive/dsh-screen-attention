import fs from 'node:fs'

const p = 'permission-plugin/lib/index.js'
let s = fs.readFileSync(p, 'utf8')
const before = s

// 1) look 的 hint：see/recognize 已合并进 look 的 read 档
s = s.replace(
  "hint: '最大速度模式（turbo 或面板开了跳过 VLM）：改用 saperm_see / saperm_recognize（纯本地 OCR/检测，快且不烧 token）",
  "hint: '最大速度模式（turbo 或面板开了跳过 VLM）：改用 saperm_look({mode:'read'})（纯本地 OCR/元素，快且不烧 token）",
)
s = s.replace(
  "hint: '面板已关闭本地模型：改用 saperm_see / saperm_recognize / saperm_ocr（纯本地，不走 VLM）'",
  "hint: '面板已关闭本地模型：改用 saperm_look({mode:'read'})（纯本地，不走 VLM）'",
)
// 2) target 描述里去掉已删的 see
s = s.replace('saperm_sheet / saperm_view / saperm_see / saperm_locate', 'saperm_sheet / saperm_view / saperm_locate')
// 3) 注释
s = s.replace('// 串起 view/scan + saperm_vlm + overlay_set', '// 串起 view + look(understand) + overlay_set')

fs.writeFileSync(p, s)
console.log('changed:', before !== s)
const left = ['saperm_see', 'saperm_vlm', 'saperm_glance', 'saperm_recognize'].filter((n) => s.includes(n))
console.log('remaining dead names:', left.length ? left : 'none')
