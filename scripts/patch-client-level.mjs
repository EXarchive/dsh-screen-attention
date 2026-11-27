// client.js：支持 level 类型（档位滑块，一次写多个字段）+ 跳过 hidden 项。
import fs from 'node:fs'

const p = 'permission-plugin/lib/client.js'
let s = fs.readFileSync(p, 'utf8')
const t0 = s

// 1) 加 patchMany（level 要一次写多个字段）
s = s.replace(
  `      const values = (schema && schema.values) || {}`,
  `      // 一次写多个字段（档位滑块改一项要同时写 turbo / localModel.* 几个字段）
      const patchMany = (obj) => {
        setBusy(true)
        api("/api/control", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(obj),
        })
          .then((r) => { if (r && r.ok === false) setErr(JSON.stringify(r)); else load() })
          .catch((e) => setErr(String((e && e.message) || e)))
          .finally(() => setBusy(false))
      }

      const values = (schema && schema.values) || {}`,
)

// 2) controlRow 开头加 level 分支
s = s.replace(
  `      const controlRow = (c) => {
        const v = getPath(values, c.path)
        // bool：一行搞定（标签 + 开关）`,
  `      const controlRow = (c) => {
        const v = getPath(values, c.path)

        // level：档位滑块。用于「几个 bool 其实是同一条降级链」的场景——
        // 独立开关看不出它们的关系，档位一眼就懂。改动时一次写 levels[i].set 的全部字段。
        if (c.type === "level") {
          const idx = (c.levels || []).findIndex((l) =>
            Object.entries(l.set || {}).every(([k, want]) => getPath(values, k) === want),
          )
          const cur = idx >= 0 ? idx : 0
          const lv = (c.levels || [])[cur] || {}
          const applyLevel = (i) => {
            const patch = {}
            for (const [k, want] of Object.entries((c.levels || [])[i].set || {})) {
              Object.assign(patch, setPath(k, want))
            }
            patchMany(patch)
          }
          return h("div", { key: c.path, className: "sa-row col" },
            h("div", { className: "sa-row-top" },
              h("span", { className: "sa-label" }, c.label),
              h("span", { className: "sa-val" }, String(lv.name || "")),
            ),
            c.desc ? h("div", { className: "sa-desc" }, c.desc) : null,
            h("input", {
              className: "sa-range", type: "range",
              min: 0, max: (c.levels || []).length - 1, step: 1,
              value: cur, disabled: busy,
              onChange: (e) => applyLevel(Number(e.target.value)),
            }),
            h("div", { className: "sa-scale" },
              (c.levels || []).map((l, i) =>
                h("span", { key: l.value ?? i, className: "sa-scale-i" + (i === cur ? " on" : "") },
                  h("b", null, l.name), l.sub ? h("em", null, l.sub) : null),
              ),
            ),
          )
        }

        // bool：一行搞定（标签 + 开关）`,
)

// 3) 渲染时过滤 hidden 项
s = s.replace(
  `      for (const c of (schema && schema.controls) || []) {`,
  `      for (const c of ((schema && schema.controls) || []).filter((x) => !x.hidden)) {`,
)

// 4) 档位刻度样式
s = s.replace(
  '.sa-skel{height:44px',
  [
    '.sa-scale{display:flex;gap:14px;margin-top:7px;font-size:10.5px;line-height:1.35}',
    '.sa-scale-i{flex:1;opacity:.32;transition:opacity .18s}',
    '.sa-scale-i.on{opacity:.95}',
    '.sa-scale-i b{font-weight:600;display:block}',
    '.sa-scale-i em{font-style:normal;font-size:10px;opacity:.62}',
    '.sa-skel{height:44px',
  ].join('\n'),
)

if (s === t0) {
  console.error('没有任何替换生效')
  process.exit(1)
}
fs.writeFileSync(p, s)
console.log('client.js 已更新')
