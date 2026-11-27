// 让面板撑满可用宽度，宽屏自动多列（窄屏自动回单列）。
import fs from 'node:fs'

const p = 'permission-plugin/lib/client.js'
let s = fs.readFileSync(p, 'utf8')
const t0 = s

// 1) 去掉 max-width，撑满
s = s.replace(
  '  position: relative; padding: 22px 24px 30px; max-width: 760px;',
  '  position: relative; padding: 22px 26px 34px; width: 100%;',
)

// 2) 分组改成自适应网格
s = s.replace(
  '.sa-group{margin-bottom:20px;animation:sa-in .34s cubic-bezier(.2,.7,.3,1)}',
  [
    '.sa-groups{display:grid;grid-template-columns:repeat(auto-fill,minmax(360px,1fr));gap:18px 20px;align-items:start}',
    '.sa-groups > .sa-group{margin-bottom:0;min-width:0}',
    '.sa-group{animation:sa-in .34s cubic-bezier(.2,.7,.3,1)}',
  ].join('\n'),
)

// 3) 骨架屏也进网格
s = s.replace(
  '          : h("div", null, h("div", { className: "sa-skel" }), h("div", { className: "sa-skel" })),',
  '          : h("div", { className: "sa-groups" }, h("div", null, h("div", { className: "sa-skel" }), h("div", { className: "sa-skel" }))),',
)

// 4) 分组列表包进 .sa-groups
s = s.replace(
  `        orderedGroups.length
          ? orderedGroups.map(({ g, items }) =>`,
  `        orderedGroups.length
          ? h("div", { className: "sa-groups" }, orderedGroups.map(({ g, items }) =>`,
)
s = s.replace(
  `                h("div", { className: "sa-card" }, items.map(controlRow)),
              ),
            )
          : h("div", { className: "sa-groups" }`,
  `                h("div", { className: "sa-card" }, items.map(controlRow)),
              ),
            ))
          : h("div", { className: "sa-groups" }`,
)

// 5) 宽屏时让数据卡更大一点，别显得空
s = s.replace(
  '.sa-stats{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-bottom:24px}',
  '.sa-stats{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin-bottom:24px;max-width:900px}',
)

fs.writeFileSync(p, s)
console.log('changed:', t0 !== s)
