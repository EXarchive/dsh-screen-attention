// 一次性改 client.js 的 CSS 与渲染结构：滚动 / 参数说明 / 数字改滑块。
// 直接读写文件，避免 pwsh 里多行字符串的引号地狱。
import fs from 'node:fs'

const p = 'permission-plugin/lib/client.js'
let s = fs.readFileSync(p, 'utf8')
const before = s

// 1) 面板自己滚动（父容器可能 overflow:hidden）
s = s.replace(
  '  position: relative; padding: 22px 24px 30px; max-width: 760px;',
  [
    '  position: relative; padding: 22px 24px 30px; max-width: 760px;',
    '  height: 100%; max-height: 100%; overflow-y: auto; overflow-x: hidden;',
    '  overscroll-behavior: contain; box-sizing: border-box; scrollbar-width: thin;',
  ].join('\n'),
)

// 2) 行样式：支持纵向布局 + 说明文字 + 数值 + 滑块
s = s.replace(
  '.sa-row{display:flex;align-items:center;justify-content:space-between;gap:18px;padding:11px 15px;border-top:1px solid var(--sa-line);transition:background .14s}',
  [
    '.sa-row{display:flex;align-items:center;justify-content:space-between;gap:18px;padding:11px 15px;border-top:1px solid var(--sa-line);transition:background .14s}',
    '.sa-row.col{display:block}',
    '.sa-row-top{display:flex;align-items:center;justify-content:space-between;gap:16px}',
    '.sa-desc{margin-top:4px;font-size:11px;line-height:1.55;opacity:.42;max-width:54ch}',
    '.sa-val{font-variant-numeric:tabular-nums;font-size:12px;opacity:.85;flex:0 0 auto;padding:2px 8px;border-radius:6px;background:rgba(127,127,127,.1)}',
    '.sa-range{-webkit-appearance:none;appearance:none;width:100%;height:4px;border-radius:3px;margin:10px 0 3px;background:rgba(127,127,127,.26);outline:none;cursor:pointer}',
    '.sa-range::-webkit-slider-thumb{-webkit-appearance:none;width:15px;height:15px;border-radius:50%;background:linear-gradient(135deg,var(--sa-accent),var(--sa-accent-2));box-shadow:0 0 10px rgba(77,141,255,.5),0 1px 3px rgba(0,0,0,.4);cursor:grab;transition:transform .12s}',
    '.sa-range::-webkit-slider-thumb:active{cursor:grabbing;transform:scale(1.15)}',
    '.sa-range::-moz-range-thumb{width:15px;height:15px;border:none;border-radius:50%;background:linear-gradient(135deg,var(--sa-accent),var(--sa-accent-2));box-shadow:0 0 10px rgba(77,141,255,.5);cursor:grab}',
  ].join('\n'),
)

// 3) controlRow：bool 保持一行；num 改滑块 + 数值；sel 带说明；每行都渲染 desc
const oldRow = `      const controlRow = (c) => {
        const v = getPath(values, c.path)
        let input
        if (c.type === "bool") {
          input = h(Toggle, { on: v === true, disabled: busy, onChange: (next) => patch(c.path, next) })
        } else if (c.type === "num") {
          input = h("input", {
            className: "sa-num", type: "number", value: v ?? "", min: c.min, max: c.max, step: c.step, disabled: busy,
            onChange: (e) => patch(c.path, Number(e.target.value)),
          })
        } else if (c.type === "sel") {
          input = h("select", {
            className: "sa-sel", value: v ?? "", disabled: busy,
            onChange: (e) => patch(c.path, e.target.value),
          }, (c.options || []).map((o) => h("option", { key: o, value: o }, o)))
        }
        return h("div", { key: c.path, className: "sa-row" }, h("span", { className: "sa-label" }, c.label), input)
      }`

const newRow = `      const controlRow = (c) => {
        const v = getPath(values, c.path)
        // bool：一行搞定（标签 + 开关）
        if (c.type === "bool") {
          return h("div", { key: c.path, className: "sa-row col" },
            h("div", { className: "sa-row-top" },
              h("span", { className: "sa-label" }, c.label),
              h(Toggle, { on: v === true, disabled: busy, onChange: (next) => patch(c.path, next) }),
            ),
            c.desc ? h("div", { className: "sa-desc" }, c.desc) : null,
          )
        }
        // num：滑块 + 实时数值（滑块粗调，数值点一下就精确输入）
        if (c.type === "num") {
          const show = c.unit ? v + " " + c.unit : v
          return h("div", { key: c.path, className: "sa-row col" },
            h("div", { className: "sa-row-top" },
              h("span", { className: "sa-label" }, c.label),
              h("span", { className: "sa-val" }, String(show ?? "—")),
            ),
            c.desc ? h("div", { className: "sa-desc" }, c.desc) : null,
            h("input", {
              className: "sa-range", type: "range",
              min: c.min ?? 0, max: c.max ?? 100, step: c.step || 1,
              value: v ?? c.min ?? 0, disabled: busy,
              onChange: (e) => patch(c.path, Number(e.target.value)),
            }),
          )
        }
        // sel：下拉 + 说明
        const sel = h("select", {
          className: "sa-sel", value: v ?? "", disabled: busy,
          onChange: (e) => patch(c.path, e.target.value),
        }, (c.options || []).map((o) => h("option", { key: o, value: o }, o)))
        return h("div", { key: c.path, className: "sa-row col" },
          h("div", { className: "sa-row-top" }, h("span", { className: "sa-label" }, c.label), sel),
          c.desc ? h("div", { className: "sa-desc" }, c.desc) : null,
        )
      }`

if (!s.includes(oldRow)) {
  console.error('controlRow 没匹配上，未修改')
  process.exit(1)
}
s = s.replace(oldRow, newRow)

fs.writeFileSync(p, s)
console.log('changed:', before !== s)
