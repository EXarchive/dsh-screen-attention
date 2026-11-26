// dsh-screen-attention-perm 的浏览器半身。
//
// 格式：client module system 的 lazy-CJS factory ——
//   window.__ModuleLoader__.load({ id: <包名>, factory: require => module.exports })
// 不用打包工具也能手写；require 用双引号（与官方产物一致），模块名是运行时注册表里的键。
//
// 做法：挂到 `shell.overlay`（全局覆盖层），渲染一个右下角可折叠面板，
// 面板内容是插件自己起的状态服务（默认 http://127.0.0.1:9334/）。
// 选 iframe 而不是重写 UI：状态台已是一套完整页面（控制开关 + 状态 + 日志），
// 嵌进来立刻可用，且面板的每次改动都不需要重新构建 client bundle。
window.__ModuleLoader__.load({
  id: `dsh-screen-attention-perm`,
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports

    const React = require("react")
    const h = React.createElement

    // 面板地址：插件 host 端起的 status-server（见 lib/index.js 的 status-server 启动逻辑）
    const PANEL_URL = "http://127.0.0.1:9334/"

    function Panel() {
      const [open, setOpen] = React.useState(false)
      const [alive, setAlive] = React.useState(null)

      // 打开时探一次服务是否在跑（服务没起就别显示白屏 iframe，直接告诉用户怎么起）
      React.useEffect(() => {
        if (!open) return
        let cancelled = false
        fetch(PANEL_URL + "api/ping", { mode: "cors" })
          .then((r) => r.ok)
          .catch(() => false)
          .then((ok) => { if (!cancelled) setAlive(!!ok) })
        return () => { cancelled = true }
      }, [open])

      const btn = {
        padding: "6px 12px",
        borderRadius: 8,
        border: "1px solid rgba(255,255,255,.18)",
        background: "rgba(20,22,28,.94)",
        color: "#e8e8e8",
        cursor: "pointer",
        fontSize: 12,
        fontFamily: "system-ui, sans-serif",
      }

      return h(
        "div",
        { style: { position: "fixed", right: 16, bottom: 16, zIndex: 2147483000, display: "flex", flexDirection: "column", alignItems: "flex-end" } },
        open
          ? h(
              "div",
              { style: { marginBottom: 8, background: "rgba(20,22,28,.96)", border: "1px solid rgba(255,255,255,.18)", borderRadius: 10, overflow: "hidden" } },
              alive === false
                ? h(
                    "div",
                    { style: { padding: 14, color: "#e8e8e8", fontSize: 12, lineHeight: 1.7, maxWidth: 380 } },
                    h("div", { style: { fontWeight: 600, marginBottom: 6 } }, "状态服务没在跑"),
                    h("div", { style: { opacity: 0.75 } }, "面板地址：", h("code", null, PANEL_URL)),
                    h("div", { style: { opacity: 0.75, marginTop: 6 } }, "在会话里让我跑一次插件状态服务即可（它会自己起在 9334）。"),
                  )
                : h("iframe", {
                    src: PANEL_URL,
                    title: "屏幕插件状态台",
                    style: { width: 440, height: 600, border: "none", background: "#14161c", display: "block" },
                  }),
            )
          : null,
        h("button", { onClick: () => setOpen(!open), style: btn, title: PANEL_URL }, open ? "收起面板" : "屏幕插件"),
      )
    }

    exports.apply = (ctx) => {
      ctx.slots.register({ name: "shell.overlay", id: "dsh-screen-attention-panel" }, () => h(Panel))
    }
    // slots 服务必须先就绪（跟在官方 client 包后面加载）
    exports.inject = ["slots"]

    return module.exports
  },
})
