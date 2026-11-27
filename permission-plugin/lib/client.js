// dsh-screen-attention-perm 的浏览器半身。
//
// 格式：client module system 的 lazy-CJS factory ——
//   window.__ModuleLoader__.load({ id: <包名>, factory: require => module.exports })
// require 用双引号（与官方产物一致），模块名是运行时注册表里的键。
//
// 这是一套**原生界面**（不是 iframe、不是浮动提示框）：
// 挂在设置页的 `settings.general.item` slot 上，和官方设置项并排。
// 数据全部走 host 端状态服务的 HTTP API（/api/schema 拿控制项定义、/api/state 拿状态、
// /api/control 写回），所以两边不用各抄一份配置定义。
window.__ModuleLoader__.load({
  id: `dsh-screen-attention-perm`,
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports

    const React = require("react")
    const h = React.createElement

    // 状态服务端口：**不能写死**。host 端按候选列表顺序抢第一个可用端口
    // （9333/9334/9335…），写死一个必然经常对不上（实测服务在 9333 而我写的是 9334）。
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
      if (!base) throw new Error("状态服务没在跑（候选端口 " + PORTS.join("/") + " 都没响应）")
      const r = await fetch(base + p, { credentials: "omit", ...init })
      return r.json()
    }

    // ── 样式（内联，避免依赖主题变量名）──
    const S = {
      card: {
        border: "1px solid rgba(127,127,127,.25)",
        borderRadius: 10,
        padding: "14px 16px",
        marginBottom: 12,
        fontFamily: "system-ui, -apple-system, sans-serif",
        fontSize: 13,
        lineHeight: 1.6,
      },
      head: { display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 10 },
      title: { fontWeight: 600, fontSize: 14 },
      row: { display: "flex", alignItems: "center", justifyContent: "space-between", padding: "5px 0", gap: 12 },
      label: { opacity: 0.82, flex: "1 1 auto" },
      sec: { marginTop: 14, marginBottom: 6, fontSize: 12, fontWeight: 600, opacity: 0.55, letterSpacing: ".04em" },
      btn: {
        padding: "4px 10px",
        fontSize: 12,
        borderRadius: 6,
        border: "1px solid rgba(127,127,127,.35)",
        background: "transparent",
        color: "inherit",
        cursor: "pointer",
      },
      input: {
        width: 84,
        padding: "3px 6px",
        fontSize: 12,
        borderRadius: 6,
        border: "1px solid rgba(127,127,127,.35)",
        background: "transparent",
        color: "inherit",
      },
      err: { color: "#e0794f", fontSize: 12, marginTop: 8 },
      kv: { display: "grid", gridTemplateColumns: "auto 1fr", columnGap: 14, rowGap: 4, fontSize: 12 },
      kvk: { opacity: 0.55 },
      dot: (ok) => ({ display: "inline-block", width: 7, height: 7, borderRadius: 4, marginRight: 6, background: ok ? "#4ea36b" : "#c25a4a" }),
    }

    // 按 path 读写嵌套对象（'vision.intervalMs' → obj.vision.intervalMs）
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

    function Panel() {
      const [schema, setSchema] = React.useState(null)
      const [state, setState] = React.useState(null)
      const [err, setErr] = React.useState(null)
      const [busy, setBusy] = React.useState(false)

      const load = React.useCallback(() => {
        Promise.all([api("/api/schema"), api("/api/state")])
          .then(([sc, st]) => {
            setSchema(sc)
            setState(st)
            setErr(null)
          })
          .catch((e) => setErr(String((e && e.message) || e) + " ｜ 状态服务没在跑时就看不到数据"))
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
          .then(() => load())
          .catch((e) => setErr(String((e && e.message) || e)))
          .finally(() => setBusy(false))
      }

      const values = (schema && schema.values) || {}

      // ── 控制项：按 schema 渲染，不写死任何一项 ──
      const controlRow = (c) => {
        const v = getPath(values, c.path)
        let input
        if (c.type === "bool") {
          input = h("input", {
            type: "checkbox",
            checked: v === true,
            disabled: busy,
            onChange: (e) => patch(c.path, e.target.checked),
          })
        } else if (c.type === "num") {
          input = h("input", {
            style: S.input,
            type: "number",
            value: v ?? "",
            min: c.min,
            max: c.max,
            step: c.step,
            disabled: busy,
            onChange: (e) => patch(c.path, Number(e.target.value)),
          })
        } else if (c.type === "sel") {
          input = h(
            "select",
            { style: S.input, value: v ?? "", disabled: busy, onChange: (e) => patch(c.path, e.target.value) },
            (c.options || []).map((o) => h("option", { key: o, value: o }, o)),
          )
        }
        return h("div", { key: c.path, style: S.row }, h("span", { style: S.label }, c.label), input)
      }

      // ── 状态：helper 在顶层（不在 guard 里），最近动作在 recent[] ──
      const guard = (state && state.guard) || {}
      const helper = (state && state.helper) || {}
      const recent = (state && state.recent) || []
      const last = recent[0] || {}
      const statusRows = [
        ["helper", helper.online === true ? "在线" : helper.online === false ? "离线" : "未知", helper.online === true],
        ["虚拟 HID", guard.hid && guard.hid.ready ? `${guard.hid.keyboard || ""} / ${guard.hid.mouse || ""}` : "未就绪", !!(guard.hid && guard.hid.ready)],
        ["上次动作", last.name ? `${last.name}${last.ms ? "  " + last.ms + "ms" : ""}` : "—", last.ok !== false],
      ]

      return h(
        "div",
        { style: S.card },
        h(
          "div",
          { style: S.head },
          h("span", { style: S.title }, "屏幕插件 · 状态台"),
          h(
            "span",
            { style: { display: "flex", gap: 8, alignItems: "center" } },
            h("span", { style: { fontSize: 11, opacity: 0.5 } }, schema && schema.updatedAt ? "已保存 " + String(schema.updatedAt).slice(11, 19) : ""),
            h("button", { style: S.btn, onClick: load, disabled: busy }, "刷新"),
          ),
        ),

        h("div", { style: S.sec }, "状态"),
        h(
          "div",
          { style: S.kv },
          statusRows.flatMap(([k, v, ok]) => [
            h("span", { key: k + "-k", style: S.kvk }, k),
            h("span", { key: k + "-v" }, h("span", { style: S.dot(ok) }), String(v)),
          ]),
        ),

        h("div", { style: S.sec }, "控制"),
        schema
          ? (schema.controls || []).map(controlRow)
          : h("div", { style: { opacity: 0.5, fontSize: 12 } }, "读取控制项中…"),

        err ? h("div", { style: S.err }, err) : null,
      )
    }

    // ── 入口图标（左侧导航列表里显示的）──
    function EntryIcon() {
      return h(
        "svg",
        { width: 18, height: 18, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.7, strokeLinecap: "round" },
        h("rect", { x: 3, y: 4.5, width: 18, height: 13, rx: 2 }),
        h("path", { d: "M9 20.5h6M12 17.5v3" }),
      )
    }

    // 面板 id：`main`(key) 与 `sidebar.panellist`(id) 靠它关联 ——
    // 照 dsh-client-ui-schedule 的官方写法：正文挂 `main`+key，入口挂 `sidebar.panellist`+id+label。
    const PANEL_ID = "screen-attention"

    exports.apply = (ctx) => {
      // 1) 面板正文
      ctx.slots.inject("main", () =>
        ctx.slots.register({ name: "main", key: PANEL_ID }, () => h(Panel)),
      )
      // 2) 左侧导航入口（图标 + 标签）
      ctx.slots.inject("sidebar.panellist", () =>
        ctx.slots.register(
          {
            name: "sidebar.panellist",
            id: PANEL_ID,
            order: 55,
            label: () => "屏幕插件",
          },
          EntryIcon,
        ),
      )
    }
    exports.inject = ["slots"]

    return module.exports
  },
})
