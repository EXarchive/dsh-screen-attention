// dsh-screen-attention-perm 的浏览器半身。
//
// 格式：client module system 的 lazy-CJS factory ——
//   window.__ModuleLoader__.load({ id: <包名>, factory: require => module.exports })
// require 用双引号（与官方产物一致），模块名是运行时注册表里的键。
//
// 挂载：`main`(key) 是面板正文，`sidebar.panellist`(id) 是左侧导航入口，
// 同一个 PANEL_ID 关联。照 dsh-client-ui-schedule 的官方写法。
//
// 视觉：注入一段 CSS（比内联样式能做开关动效、hover、分组分隔），
// 控制项按 path 前缀分组渲染；分组规则集中在 GROUP_OF，加开关不用改结构。
window.__ModuleLoader__.load({
  id: `dsh-screen-attention-perm`,
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports

    const React = require("react")
    const h = React.createElement

    // 状态服务端口：不能写死（host 端按候选列表抢第一个可用端口）
    const PORTS = [9333, 9334, 9335, 18080, 28080]
    let BASE = null
    const discover = async () => {
      if (BASE) return BASE
      for (const p of PORTS) {
        try {
          const r = await fetch(`http://127.0.0.1:${p}/api/ping`, { signal: AbortSignal.timeout(600) })
          if (r.ok) {
            const j = await r.json()
            if (j && j.ok) {
              BASE = `http://127.0.0.1:${p}`
              return BASE
            }
          }
        } catch {}
      }
      return null
    }
    const api = async (p, init) => {
      const base = await discover()
      if (!base) throw new Error("状态服务没在跑")
      const r = await fetch(base + p, { credentials: "omit", ...init })
      return r.json()
    }

    const getPath = (o, path) => path.split(".").reduce((a, k) => (a == null ? undefined : a[k]), o)
    const setPath = (path, v) => {
      const segs = path.split(".")
      const root = {}
      let cur = root
      segs.forEach((k, i) => {
        if (i === segs.length - 1) cur[k] = v
        else cur = cur[k] = {}
      })
      return root
    }

    // ── 分组：path 前缀 → 组 ──
    // 只影响展示顺序与标题，不改变控制项本身；新开关落在哪组由第一段决定。
    const GROUPS = [
      { key: "perf", title: "性能", icon: "⚡", match: (p) => p === "turbo" || p.startsWith("localModel.") },
      { key: "vision", title: "视觉流", icon: "👁", match: (p) => p.startsWith("vision.") },
      { key: "inject", title: "会话注入", icon: "💬", match: (p) => p.startsWith("inject.") },
      { key: "input", title: "输入方式", icon: "🖱", match: (p) => p.startsWith("input.") },
      { key: "overlay", title: "浮窗显示", icon: "🪟", match: (p) => p.startsWith("overlay.") },
      { key: "guard", title: "安全", icon: "🛡", match: (p) => p.startsWith("guard.") },
    ]
    const groupOf = (path) => GROUPS.find((g) => g.match(path)) || { key: "other", title: "其它", icon: "•" }

    // ── 注入样式（一次）──
    const CSS = `
.sa-panel{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;font-size:13px;color:inherit;padding:18px 20px 24px;max-width:720px}
.sa-head{display:flex;align-items:baseline;justify-content:space-between;gap:12px;margin-bottom:14px}
.sa-title{font-size:16px;font-weight:650;letter-spacing:.2px}
.sa-title small{font-weight:400;opacity:.45;font-size:11px;margin-left:8px}
.sa-refresh{border:1px solid rgba(127,127,127,.32);background:transparent;color:inherit;border-radius:7px;padding:4px 11px;font-size:12px;cursor:pointer;transition:background .15s,border-color .15s}
.sa-refresh:hover{background:rgba(127,127,127,.12);border-color:rgba(127,127,127,.5)}
.sa-refresh[disabled]{opacity:.4;cursor:default}
.sa-badges{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:18px}
.sa-badge{display:flex;align-items:center;gap:7px;padding:6px 11px;border-radius:9px;background:rgba(127,127,127,.09);border:1px solid rgba(127,127,127,.14);font-size:12px}
.sa-badge b{font-weight:600}
.sa-badge span{opacity:.6}
.sa-dot{width:7px;height:7px;border-radius:50%;flex:0 0 auto}
.sa-dot.on{background:#43c77d;box-shadow:0 0 0 3px rgba(67,199,125,.16)}
.sa-dot.off{background:#8a8a8a;box-shadow:0 0 0 3px rgba(138,138,138,.14)}
.sa-dot.bad{background:#e2685a;box-shadow:0 0 0 3px rgba(226,104,90,.16)}
.sa-group{margin-bottom:16px}
.sa-group-head{display:flex;align-items:center;gap:8px;margin-bottom:7px;font-size:11.5px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;opacity:.5}
.sa-group-head::after{content:"";flex:1;height:1px;background:linear-gradient(to right,rgba(127,127,127,.22),transparent)}
.sa-row{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:7px 2px;border-radius:6px;transition:background .12s}
.sa-row:hover{background:rgba(127,127,127,.06)}
.sa-label{flex:1 1 auto;opacity:.88}
.sa-toggle{width:36px;height:20px;border-radius:10px;border:none;padding:0;position:relative;cursor:pointer;flex:0 0 auto;background:rgba(127,127,127,.28);transition:background .18s ease}
.sa-toggle::after{content:"";position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.3);transition:transform .18s cubic-bezier(.4,0,.2,1)}
.sa-toggle.on{background:#3d7eff}
.sa-toggle.on::after{transform:translateX(16px)}
.sa-toggle:disabled{opacity:.45;cursor:default}
.sa-num,.sa-sel{width:92px;padding:4px 8px;font-size:12px;border-radius:7px;border:1px solid rgba(127,127,127,.3);background:rgba(127,127,127,.07);color:inherit;outline:none;transition:border-color .15s}
.sa-num:focus,.sa-sel:focus{border-color:#3d7eff}
.sa-err{margin-top:12px;padding:9px 12px;border-radius:8px;background:rgba(226,104,90,.12);border:1px solid rgba(226,104,90,.28);font-size:12px;color:#e2685a}
.sa-loading{opacity:.45;font-size:12px;padding:10px 2px}
`
    let cssDone = false
    const ensureCss = () => {
      if (cssDone || typeof document === "undefined") return
      try {
        const el = document.createElement("style")
        el.setAttribute("data-sa-panel", "1")
        el.textContent = CSS
        document.head.appendChild(el)
        cssDone = true
      } catch {}
    }

    function Toggle({ on, disabled, onChange }) {
      return h("button", {
        className: "sa-toggle" + (on ? " on" : ""),
        disabled,
        onClick: () => onChange(!on),
        role: "switch",
        "aria-checked": on ? "true" : "false",
      })
    }

    function Panel() {
      const [schema, setSchema] = React.useState(null)
      const [state, setState] = React.useState(null)
      const [err, setErr] = React.useState(null)
      const [busy, setBusy] = React.useState(false)

      React.useEffect(() => { ensureCss() }, [])

      const load = React.useCallback(() => {
        Promise.all([api("/api/schema"), api("/api/state")])
          .then(([sc, st]) => {
            setSchema(sc)
            setState(st)
            setErr(null)
          })
          .catch((e) => setErr(String((e && e.message) || e)))
      }, [])

      React.useEffect(() => {
        load()
        const t = setInterval(load, 4000)
        return () => clearInterval(t)
      }, [load])

      const patch = (path, value) => {
        setBusy(true)
        api("/api/control", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(setPath(path, value)),
        })
          .then((r) => { if (r && r.ok === false) setErr(JSON.stringify(r)); else load() })
          .catch((e) => setErr(String((e && e.message) || e)))
          .finally(() => setBusy(false))
      }

      const values = (schema && schema.values) || {}
      const guard = (state && state.guard) || {}
      const helper = (state && state.helper) || {}
      const recent = (state && state.recent) || []
      const last = recent[0] || {}

      const dotCls = (v) => (v === true ? "on" : v === false ? "bad" : "off")
      const badges = [
        { k: "helper", v: helper.online === true ? "在线" : helper.online === false ? "离线" : "未知", cls: dotCls(helper.online) },
        { k: "HID", v: guard.hid && guard.hid.ready ? "就绪" : "未就绪", cls: dotCls(!!(guard.hid && guard.hid.ready)) },
        { k: "上次", v: last.name ? `${last.name}${last.ms ? " · " + last.ms + "ms" : ""}` : "—", cls: "off" },
      ]

      const controlRow = (c) => {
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
      }

      // 按组归集控制项（保持 schema 里的相对顺序）
      const byGroup = new Map()
      for (const c of (schema && schema.controls) || []) {
        const g = groupOf(c.path)
        if (!byGroup.has(g.key)) byGroup.set(g.key, { g, items: [] })
        byGroup.get(g.key).items.push(c)
      }
      // 末尾补上 other：否则将来新增的、不匹配任何 GROUPS 的控制项会**静默消失**
      // （面板看不见，但配置里还在——比报错更难查）。
      const orderedGroups = [...GROUPS.map((g) => byGroup.get(g.key)), byGroup.get("other")].filter(Boolean)

      return h(
        "div",
        { className: "sa-panel" },
        h("div", { className: "sa-head" },
          h("div", { className: "sa-title" }, "屏幕插件 · 状态台",
            schema && schema.updatedAt ? h("small", null, "已保存 " + String(schema.updatedAt).slice(11, 19)) : null),
          h("button", { className: "sa-refresh", onClick: load, disabled: busy }, "刷新"),
        ),
        h("div", { className: "sa-badges" },
          badges.map((b) => h("div", { key: b.k, className: "sa-badge" },
            h("span", { className: "sa-dot " + b.cls }), h("span", null, b.k), h("b", null, b.v))),
        ),
        orderedGroups.length
          ? orderedGroups.map(({ g, items }) => h("div", { key: g.key, className: "sa-group" },
              h("div", { className: "sa-group-head" }, h("span", null, g.icon), h("span", null, g.title)),
              items.map(controlRow),
            ))
          : h("div", { className: "sa-loading" }, "读取控制项中…"),
        err ? h("div", { className: "sa-err" }, err) : null,
      )
    }

    // ── 左侧导航入口图标 ──
    function EntryIcon() {
      return h(
        "svg",
        { width: 18, height: 18, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.7, strokeLinecap: "round" },
        h("rect", { x: 3, y: 4.5, width: 18, height: 13, rx: 2 }),
        h("path", { d: "M9 20.5h6M12 17.5v3" }),
      )
    }

    // `main`(key) 与 `sidebar.panellist`(id) 靠它关联
    const PANEL_ID = "screen-attention"

    exports.apply = (ctx) => {
      ctx.slots.inject("main", () =>
        ctx.slots.register({ name: "main", key: PANEL_ID }, () => h(Panel)),
      )
      ctx.slots.inject("sidebar.panellist", () =>
        ctx.slots.register(
          { name: "sidebar.panellist", id: PANEL_ID, order: 55, label: () => "屏幕插件" },
          EntryIcon,
        ),
      )
    }
    exports.inject = ["slots"]

    return module.exports
  },
})
