// 验证：默认全屏 / 显式 hwnd 走窗口截图 / 分辨率默认 1600
import { apply } from '../permission-plugin/lib/index.js'

const t = new Map()
apply({
  tools: { register(d) { t.set(d.name, d); return d } },
  on() {}, effect(f) { f() }, injectToSession() {},
  agents: { currentInitiator: () => undefined, get: () => undefined },
  attachments: { saveImages: async () => [] },
  get: () => undefined, log() {}, warn() {},
})
await new Promise((r) => setTimeout(r, 2500))

const h = await t.get('saperm_health').execute({})
const di = h.display
console.log('屏幕 ' + di.physical.w + 'x' + di.physical.h + '\n')

// 1) 默认：必须全屏
console.log('=== 1) 默认（不传任何参数）→ 应全屏 ===')
const d = await t.get('saperm_look').execute({ mode: 'peek' })
console.log('  from=' + d.from + '  ' + d.imageW + 'x' + d.imageH +
  '  rect=' + JSON.stringify(d.rect))
console.log('  判据: from 必须是 fullscreen，宽度应 ≈ ' + Math.min(1600, di.physical.w))
console.log('  ' + (d.from === 'fullscreen' ? '✓ 全屏' : '✗ 不是全屏！'))

// 2) 显式 hwnd（后台窗口）→ 应走窗口截图
const list = await t.get('saperm_window').execute({ action: 'list' })
const wins = (list.windows || []).filter((w) => w.w >= 300 && !w.fg)
const bg = wins[0]
if (!bg) {
  console.log('\n=== 2) 没有后台窗口可测 ===')
} else {
  console.log('\n=== 2) 显式 hwnd（后台窗口）→ 应走窗口截图 ===')
  console.log('  目标: "' + String(bg.title || '').slice(0, 40) + '"  ' + bg.w + 'x' + bg.h)
  const w = await t.get('saperm_look').execute({ mode: 'peek', hwnd: bg.hwnd })
  console.log('  from=' + w.from + '  hwnd=' + w.hwnd + '  ' + w.imageW + 'x' + w.imageH)
  console.log('  rect=' + JSON.stringify(w.rect) + '  wasMinimized=' + w.wasMinimized + '  blank=' + w.blank)
  console.log('  ' + (w.from === 'window:explicit' ? '✓ 走了窗口截图' : '✗ from=' + w.from))

  // 3) 后台截图内容校验
  if (w.path) {
    console.log('\n=== 3) 后台截图内容校验（OCR）===')
    const helper = await import('../permission-plugin/local-exam/core/input/helper.mjs')
    const o = await helper.call('ocr_file', { path: w.path }, { timeoutMs: 90_000 })
    console.log('  OCR ' + o.lines + ' 行  engine=' + o.engine)
    const items = Array.isArray(o.items) ? o.items : []
    console.log('  前 4 行: ' + items.slice(0, 4).map((x) => '"' + String(x.text || '').slice(0, 18) + '"').join(' '))
    console.log('  ' + (Number(o.lines) > 0 ? '✓ 截到了真实内容（非空白）' : '✗ 空白图'))
  }
}

// 4) quality 档位实测
console.log('\n=== 4) quality 档位 ===')
for (const q of ['low', 'standard', 'high', 'ultra', 'full']) {
  const r = await t.get('saperm_look').execute({ mode: 'peek', quality: q })
  console.log('  ' + q.padEnd(9) + ' 输出 ' + (r.imageW + 'x' + r.imageH).padEnd(12) +
    ' 源 ' + (r.srcW || '?') + 'x' + (r.srcH || '?') + '  tokens≈' + Math.round((r.imageW / 42) * (r.imageH / 42)))
}

process.exit(0)
