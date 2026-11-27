// 面板补「最近动作」列表：state.recent 里有多条，之前只显示了第一条。
import fs from 'node:fs'

const p = 'permission-plugin/lib/client.js'
let s = fs.readFileSync(p, 'utf8')
const t0 = s

// 1) 在分组网格之后插入最近动作区块
s = s.replace(
  `        err ? h("div", { className: "sa-err" }, err) : null,`,
  `        // 最近动作：state.recent 里保留多条，之前只显示了第一条，看不出行为历史
        recent.length
          ? h("div", { className: "sa-group sa-recent" },
              h("div", { className: "sa-ghead" },
                h("span", { className: "sa-gicon" }, h(Icon, { name: "other", size: 13 })),
                h("span", { className: "sa-gtitle" }, "最近动作"),
                h("span", { className: "sa-ghint" }, "最新 " + Math.min(recent.length, 8) + " 条"),
                h("span", { className: "sa-gline" }),
              ),
              h("div", { className: "sa-card" },
                recent.slice(0, 8).map((ev, i) =>
                  h("div", { key: i, className: "sa-ev" },
                    h("span", { className: "sa-ev-t" }, String(ev.at || "").slice(11, 19) || "—"),
                    h("span", { className: "sa-ev-n" }, String(ev.name || ev.kind || "?").replace(/^saperm_/, "")),
                    h("span", { className: "sa-ev-ms" }, ev.ms ? ev.ms + "ms" : ""),
                    h("span", { className: "sa-dot " + (ev.ok === false ? "bad" : "on") }),
                  ),
                ),
              ),
            )
          : null,

        err ? h("div", { className: "sa-err" }, err) : null,`,
)

// 2) 最近动作的样式
s = s.replace(
  '.sa-skel{height:44px',
  [
    '.sa-recent{margin-top:22px}',
    '.sa-recent .sa-card{padding:4px 0}',
    '.sa-ev{display:grid;grid-template-columns:auto 1fr auto auto;align-items:center;gap:12px;padding:7px 15px;font-size:12px;border-top:1px solid var(--sa-line)}',
    '.sa-ev:first-child{border-top:none}',
    '.sa-ev-t{opacity:.42;font-variant-numeric:tabular-nums;font-size:11px}',
    '.sa-ev-n{font-weight:500}',
    '.sa-ev-ms{opacity:.45;font-variant-numeric:tabular-nums;font-size:11px}',
    '.sa-skel{height:44px',
  ].join('\n'),
)

fs.writeFileSync(p, s)
console.log('changed:', t0 !== s)
