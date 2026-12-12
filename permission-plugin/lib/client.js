// dsh-screen-attention-perm 的浏览器半身。
//
// 格式：client module system 的 lazy-CJS factory ——
//   window.__ModuleLoader__.load({ id: <包名>, factory: require => module.exports })
// require 用双引号（与官方产物一致），模块名是运行时注册表里的键。
//
// 挂载：`main`(key) 是面板正文，`sidebar.panellist`(id) 是左侧导航入口，同一个 PANEL_ID 关联
// （照 dsh-client-ui-schedule 的官方写法）。
//
// 视觉：注入一段 CSS 做完整设计系统 —— 毛玻璃卡片、渐变标题、大号数据卡、
// 环形状态环、自定义渐变开关、入场 stagger 动画。分组规则集中在 GROUPS，
// 渲染结构不随开关增减而变化。
window.__ModuleLoader__.load({
  id: `dsh-screen-attention-perm`,
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports

    const React = require("react")
    const h = React.createElement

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

    // ── 分组（只影响展示，不改变控制项）──
    // 末尾补 other：将来新增的、不匹配任何规则的控制项不能静默消失。
    const GROUPS = [
      { key: "perf", title: "性能", hint: "算力与速度（含运算设备）", match: (p) => p === "perf" || p === "turbo" || p.startsWith("localModel.") || p.startsWith("compute.") },
      { key: "vision", title: "视觉流", hint: "持续观察", match: (p) => p.startsWith("vision.") },
      { key: "inject", title: "会话注入", hint: "回传通道", match: (p) => p.startsWith("inject.") },
      { key: "narrate", title: "讲解", hint: "说给人听", match: (p) => p.startsWith("narrate.") },
      { key: "input", title: "输入方式", hint: "三种后端", match: (p) => p.startsWith("input.") },
      { key: "overlay", title: "浮窗", hint: "屏幕叠层", match: (p) => p.startsWith("overlay.") },
      { key: "guard", title: "安全", hint: "空闲与保护", match: (p) => p.startsWith("guard.") },
    ]
    const groupOf = (path) => GROUPS.find((g) => g.match(path)) || { key: "other", title: "其它", hint: "" }

    // 分组图标（内联 SVG，跟随文字颜色）
    const ICONS = {
      perf: "M13 2 4.5 13.5h6L9 22l8.5-11.5h-6L13 2Z",
      vision: "M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12Zm10 2.6a2.6 2.6 0 1 0 0-5.2 2.6 2.6 0 0 0 0 5.2Z",
      narrate: "M3 10v4h4l5 4V6L7 10H3Zm12.5-2.5a5 5 0 0 1 0 9M18 5a9 9 0 0 1 0 14",
      inject: "M4 4h16v10H8l-4 4V4Z",
      input: "M6 3h9l4 4v14H6V3Zm3 9h7M9 15h7",
      overlay: "M3 5h18v12H3zM8 21h8",
      guard: "M12 2 4 5v6c0 5 3.4 9.3 8 11 4.6-1.7 8-6 8-11V5l-8-3Z",
      other: "M12 8v8M8 12h8",
    }
    function Icon({ name, size = 14 }) {
      const d = ICONS[name] || ICONS.other
      return h(
        "svg",
        { width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true" },
        h("path", { d }),
      )
    }

    // ── 设计系统 ──
    const CSS = `
.sa-root{
  --sa-accent: #4d8dff;
  --sa-accent-2: #7c5cff;
  --sa-ok: #3ecf8e;
  --sa-bad: #ff6b5e;
  --sa-line: rgba(127,127,127,.16);
  --sa-surface: rgba(127,127,127,.055);
  position: relative; padding: 22px 26px 34px;
  width: 100%; min-width: 0; flex: 1 1 auto; align-self: stretch;
  height: 100%; max-height: 100%; overflow-y: auto; overflow-x: hidden;
  overscroll-behavior: contain; box-sizing: border-box; scrollbar-width: thin;
  font-family: system-ui,-apple-system,"Segoe UI",sans-serif; font-size: 13px; color: inherit;
  animation: sa-in .28s cubic-bezier(.2,.7,.3,1);
}
.sa-root::before{
  content:""; position:absolute; inset:-40px -60px auto; height:260px; z-index:-1; pointer-events:none;
  background:
    radial-gradient(60% 100% at 18% 0%, rgba(77,141,255,.16), transparent 70%),
    radial-gradient(50% 100% at 82% 0%, rgba(124,92,255,.14), transparent 70%);
  filter: blur(6px);
}
@keyframes sa-in{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
@keyframes sa-pulse{0%,100%{box-shadow:0 0 0 0 rgba(62,207,142,.45)}50%{box-shadow:0 0 0 5px rgba(62,207,142,0)}}
@keyframes sa-shimmer{from{background-position:200% 0}to{background-position:-200% 0}}

.sa-head{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;margin-bottom:20px}
.sa-title{
  font-size:19px;font-weight:700;letter-spacing:-.01em;line-height:1.2;
  background:linear-gradient(92deg,var(--sa-accent),var(--sa-accent-2) 65%,var(--sa-accent));
  -webkit-background-clip:text;background-clip:text;color:transparent;
}
.sa-sub{margin-top:5px;font-size:11.5px;letter-spacing:.02em;opacity:.42}
.sa-actions{display:flex;align-items:center;gap:8px}
.sa-live{display:flex;align-items:center;gap:6px;font-size:11px;opacity:.5;letter-spacing:.06em;text-transform:uppercase}
.sa-live i{width:6px;height:6px;border-radius:50%;background:var(--sa-ok);animation:sa-pulse 2.4s ease-out infinite}
.sa-refresh{
  border:1px solid var(--sa-line);background:var(--sa-surface);color:inherit;border-radius:9px;
  padding:5px 12px;font-size:12px;cursor:pointer;transition:background .16s,border-color .16s,transform .12s;
}
.sa-refresh:hover{background:rgba(127,127,127,.14);border-color:rgba(127,127,127,.34)}
.sa-refresh:active{transform:scale(.97)}
.sa-refresh[disabled]{opacity:.4;cursor:default}

/* 数据卡 */
.sa-stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px;margin-bottom:24px}
.sa-stat{
  position:relative;padding:14px 15px 13px;border-radius:16px;overflow:hidden;
  background:linear-gradient(160deg,rgba(127,127,127,.10),rgba(127,127,127,.035) 60%);
  border:1px solid rgba(127,127,127,.22);
  backdrop-filter:blur(16px);-webkit-backdrop-filter:blur(16px);
  box-shadow:inset 0 1px 0 rgba(255,255,255,.05),0 6px 18px -12px rgba(0,0,0,.6);
  transition:border-color .2s,transform .18s,box-shadow .2s;
}
.sa-stat::after{content:'';position:absolute;inset:0 auto auto 0;width:100%;height:1px;background:linear-gradient(90deg,transparent,rgba(255,255,255,.16),transparent)}
.sa-stat:hover{transform:translateY(-2px);border-color:rgba(127,127,127,.38);box-shadow:inset 0 1px 0 rgba(255,255,255,.07),0 10px 26px -14px rgba(0,0,0,.75)}
.sa-stat-k{display:flex;align-items:center;gap:6px;font-size:10.5px;letter-spacing:.1em;text-transform:uppercase;opacity:.45;margin-bottom:8px}
.sa-stat-v{font-size:22px;font-weight:700;letter-spacing:-.03em;font-variant-numeric:tabular-nums;line-height:1.1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:inherit}
.sa-stat-v.sm{font-size:13px;font-weight:500;letter-spacing:0}
.sa-stat-u{font-size:11px;opacity:.4;margin-left:3px;font-weight:400}
.sa-led{position:absolute;right:13px;top:13px;width:7px;height:7px;border-radius:50%}
.sa-led.on{background:var(--sa-ok);animation:sa-pulse 2.4s ease-out infinite}
.sa-led.off{background:rgba(127,127,127,.55)}
.sa-led.bad{background:var(--sa-bad)}

/* 分组 */
/* 瀑布流：grid 会让矮列下方留大片空白（实测性能列 2 项、视觉流列 5 项，差一半高度）。
   multi-column 让内容顺着列流，列高自动平衡。 */
.sa-groups{column-width:330px;column-gap:20px;column-fill:balance}
.sa-groups > .sa-group{break-inside:avoid;page-break-inside:avoid;margin-bottom:18px}
.sa-group{animation:sa-in .34s cubic-bezier(.2,.7,.3,1)}
.sa-ghead{display:flex;align-items:center;gap:8px;margin-bottom:9px}
.sa-gicon{display:flex;align-items:center;justify-content:center;width:26px;height:26px;border-radius:9px;color:var(--sa-accent);background:linear-gradient(150deg,rgba(77,141,255,.20),rgba(124,92,255,.12));border:1px solid rgba(77,141,255,.28);box-shadow:inset 0 1px 0 rgba(255,255,255,.08)}
.sa-gtitle{font-size:13px;font-weight:650;letter-spacing:.01em}
.sa-ghint{font-size:10.5px;opacity:.32;margin-left:2px;letter-spacing:.02em}
.sa-gline{flex:1;height:1px;background:linear-gradient(to right,var(--sa-line),transparent)}
.sa-card{position:relative;background:rgba(127,127,127,.05);border:1px solid rgba(127,127,127,.2);border-radius:15px;overflow:hidden;backdrop-filter:blur(12px);-webkit-backdrop-filter:blur(12px);box-shadow:0 8px 24px -18px rgba(0,0,0,.7)}
.sa-row{display:flex;align-items:center;justify-content:space-between;gap:18px;padding:11px 15px;border-top:1px solid var(--sa-line);transition:background .14s}
.sa-row.col{display:block}
.sa-row-top{display:flex;align-items:center;justify-content:space-between;gap:16px}
.sa-desc{margin-top:5px;font-size:11.5px;line-height:1.6;opacity:.58;max-width:54ch}
.sa-val{font-variant-numeric:tabular-nums;font-size:12px;opacity:.85;flex:0 0 auto;padding:2px 8px;border-radius:6px;background:rgba(127,127,127,.1)}
.sa-range{-webkit-appearance:none;appearance:none;width:100%;height:6px;border-radius:4px;margin:11px 0 4px;background:rgba(127,127,127,.32);outline:none;cursor:pointer;transition:background .15s}
.sa-range:hover{background:rgba(127,127,127,.42)}
.sa-range::-webkit-slider-thumb{-webkit-appearance:none;width:15px;height:15px;border-radius:50%;background:linear-gradient(135deg,var(--sa-accent),var(--sa-accent-2));box-shadow:0 0 10px rgba(77,141,255,.5),0 1px 3px rgba(0,0,0,.4);cursor:grab;transition:transform .12s}
.sa-range::-webkit-slider-thumb:active{cursor:grabbing;transform:scale(1.15)}
.sa-range::-moz-range-thumb{width:15px;height:15px;border:none;border-radius:50%;background:linear-gradient(135deg,var(--sa-accent),var(--sa-accent-2));box-shadow:0 0 10px rgba(77,141,255,.5);cursor:grab}
.sa-card .sa-row:first-child{border-top:none}
.sa-row:hover{background:linear-gradient(90deg,rgba(77,141,255,.07),rgba(127,127,127,.05))}
.sa-label{flex:1 1 auto;opacity:.9;line-height:1.35}

/* 开关 */
.sa-toggle{
  width:40px;height:22px;border-radius:11px;border:none;padding:0;position:relative;cursor:pointer;flex:0 0 auto;
  background:rgba(127,127,127,.26);transition:background .22s ease,box-shadow .22s ease;
}
.sa-toggle::after{
  content:"";position:absolute;top:2px;left:2px;width:18px;height:18px;border-radius:50%;background:#fff;
  box-shadow:0 1px 4px rgba(0,0,0,.35);transition:transform .22s cubic-bezier(.34,1.4,.64,1);
}
.sa-toggle.on{background:linear-gradient(135deg,var(--sa-accent),var(--sa-accent-2));box-shadow:0 0 16px rgba(77,141,255,.5),inset 0 1px 0 rgba(255,255,255,.25)}
.sa-toggle.on::after{transform:translateX(18px)}
.sa-toggle:disabled{opacity:.45;cursor:default}

/* 数字 / 下拉 */
.sa-num,.sa-sel{
  width:96px;padding:5px 9px;font-size:12px;border-radius:9px;border:1px solid var(--sa-line);
  background:rgba(127,127,127,.08);color:inherit;outline:none;
  font-variant-numeric:tabular-nums;transition:border-color .16s,box-shadow .16s,background .16s;
  -moz-appearance:textfield;
}
.sa-num::-webkit-outer-spin-button,.sa-num::-webkit-inner-spin-button{-webkit-appearance:none;margin:0}
.sa-num:focus,.sa-sel:focus{border-color:var(--sa-accent);box-shadow:0 0 0 3px rgba(77,141,255,.16);background:rgba(127,127,127,.12)}
.sa-unit{margin-left:-6px;font-size:11px;opacity:.38;flex:0 0 auto}

/* 异常 / 骨架 */
.sa-err{margin-top:16px;padding:11px 14px;border-radius:11px;background:rgba(255,107,94,.1);border:1px solid rgba(255,107,94,.26);font-size:12px;color:#ff8d82;line-height:1.5}
@media (prefers-reduced-motion: reduce){.sa-root,.sa-group{animation:none!important}.sa-live i,.sa-led.on{animation:none!important}}
.sa-scale{display:flex;gap:14px;margin-top:7px;font-size:10.5px;line-height:1.35}
.sa-scale-i{flex:1;opacity:.32;transition:opacity .18s}
.sa-scale-i.on{opacity:.95}
.sa-scale-i b{font-weight:600;display:block}
.sa-scale-i em{font-style:normal;font-size:10px;opacity:.62}
.sa-recent{margin-top:22px}
.sa-recent .sa-card{padding:4px 0}
.sa-ev{display:grid;grid-template-columns:64px 1fr 64px 8px;align-items:center;gap:12px;padding:7px 15px;font-size:12px;border-top:1px solid var(--sa-line)}
.sa-ev .sa-dot{justify-self:end}
.sa-ev:first-child{border-top:none}
.sa-ev-t{opacity:.42;font-variant-numeric:tabular-nums;font-size:11px}
.sa-ev-n{font-weight:500}
.sa-ev-ms{opacity:.45;font-variant-numeric:tabular-nums;font-size:11px}
.sa-skipnote{margin:0 0 8px;padding:7px 11px;border-radius:9px;font-size:11.5px;line-height:1.5;color:#ffc46b;background:rgba(255,196,107,.1);border:1px solid rgba(255,196,107,.24)}
.sa-evfilter{margin-left:auto;width:150px;padding:4px 9px;font-size:11.5px;border-radius:8px;border:1px solid var(--sa-line);background:rgba(127,127,127,.08);color:inherit;outline:none}
.sa-evfilter:focus{border-color:var(--sa-accent);box-shadow:0 0 0 2px rgba(77,141,255,.14)}
.sa-evactions{padding:3px 10px;font-size:11px}
.sa-seg{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin-top:10px}
.sa-seg-item{padding:11px 6px 10px;border-radius:11px;border:1px solid rgba(127,127,127,.24);background:rgba(127,127,127,.06);color:inherit;cursor:pointer;text-align:center;transition:border-color .16s,background .16s,box-shadow .16s,transform .12s}
.sa-seg-item:hover{border-color:rgba(127,127,127,.42);background:rgba(127,127,127,.1)}
.sa-seg-item:active{transform:scale(.97)}
.sa-seg-item b{display:block;font-size:12.5px;font-weight:650;letter-spacing:.01em}
.sa-seg-item em{display:block;font-style:normal;font-size:9.5px;opacity:.5;margin-top:4px;letter-spacing:.02em}
.sa-seg-item.on{border-color:var(--sa-accent);background:linear-gradient(150deg,rgba(77,141,255,.2),rgba(124,92,255,.12));box-shadow:0 0 0 2px rgba(77,141,255,.18),inset 0 1px 0 rgba(255,255,255,.08)}
.sa-seg-item.on em{opacity:.75}
.sa-seg-item:disabled{opacity:.5;cursor:default}
.sa-skel{height:44px;border-radius:14px;margin-bottom:10px;background:linear-gradient(90deg,rgba(127,127,127,.06) 25%,rgba(127,127,127,.13) 37%,rgba(127,127,127,.06) 63%);background-size:200% 100%;animation:sa-shimmer 1.4s linear infinite}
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

    function Stat({ label, value, unit, led, icon }) {
      const cls = typeof value === "string" && value.length > 12 ? "sa-stat-v sm" : "sa-stat-v"
      return h("div", { className: "sa-stat" },
        led ? h("span", { className: "sa-led " + led }) : null,
        h("div", { className: "sa-stat-k" }, icon ? h(Icon, { name: icon, size: 12 }) : null, h("span", null, label)),
        h("div", { className: cls }, String(value), unit ? h("span", { className: "sa-stat-u" }, unit) : null),
      )
    }

    function Panel() {
      const [schema, setSchema] = React.useState(null)
      const [state, setState] = React.useState(null)
      const [err, setErr] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [tick, setTick] = React.useState(0)
      const [evFilter, setEvFilter] = React.useState("")
      const [evCleared, setEvCleared] = React.useState(false)

      React.useEffect(() => { ensureCss() }, [])

      const load = React.useCallback(() => {
        Promise.all([api("/api/schema"), api("/api/state")])
          .then(([sc, st]) => { setSchema(sc); setState(st); setErr(null); setTick((t) => t + 1) })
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

      // 一次写多个字段（档位滑块改一项要同时写 turbo / localModel.* 几个字段）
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

      // 恢复默认：整体覆盖配置（服务端 replace 语义），不是深合并
      const resetAll = () => {
        if (typeof window !== 'undefined' && !window.confirm('把所有控制项恢复到默认值？')) return
        setBusy(true)
        api("/api/control/reset", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })
          .then((r) => { if (r && r.ok === false) setErr(JSON.stringify(r)); else load() })
          .catch((e) => setErr(String((e && e.message) || e)))
          .finally(() => setBusy(false))
      }

      // 导出当前控制项成 JSON 文件。用途：换机器、备份、把一套调好的参数带给别人。
  // 用 Blob + a.download 而不是让服务端返 Content-Disposition —— 面板是同源页面，
  // 走前端下载能省一次服务端特判，也让"导出的是我刚才在界面上看到的这份"更直观。
  const exportControl = () => {
    setBusy(true)
    api("/api/control/export")
      .then((r) => {
        if (!r || r.ok === false) { setErr(JSON.stringify(r)); return }
        const blob = new Blob([JSON.stringify(r, null, 2)], { type: "application/json" })
        const url = URL.createObjectURL(blob)
        const a = document.createElement("a")
        a.href = url
        const ts = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")
        a.download = "saperm-control-" + ts + ".json"
        document.body.appendChild(a)
        a.click()
        document.body.removeChild(a)
        setTimeout(() => URL.revokeObjectURL(url), 3000)
      })
      .catch((e) => setErr(String((e && e.message) || e)))
      .finally(() => setBusy(false))
  }

  // 导入 JSON 文件。默认 **merge**（只覆盖文件里给出的键，本机其它设置不动），
  // 换机器时想整份替换就走接口的 ?replace=1（界面上不暴露，免得误点把配置削掉一半）。
  const importControl = () => {
    const inp = document.createElement("input")
    inp.type = "file"
    inp.accept = ".json,application/json"
    inp.onchange = () => {
      const f = inp.files && inp.files[0]
      if (!f) return
      const rd = new FileReader()
      rd.onload = () => {
        let parsed
        try { parsed = JSON.parse(String(rd.result)) } catch { setErr("文件不是合法 JSON"); return }
        const patch = (parsed && parsed.control) ? parsed.control : parsed
        if (!patch || typeof patch !== "object" || Array.isArray(patch)) { setErr("文件里没有可导入的配置对象"); return }
        const n = Object.keys(patch).length
        if (typeof window !== "undefined" && !window.confirm("导入这份配置？会覆盖 " + n + " 个顶层设置，其余保持不变")) return
        setBusy(true)
        api("/api/control/import", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(parsed) })
          .then((r) => { if (r && r.ok === false) setErr(JSON.stringify(r)); else load() })
          .catch((e) => setErr(String((e && e.message) || e)))
          .finally(() => setBusy(false))
      }
      rd.readAsText(f)
    }
    inp.click()
  }

  const values = (schema && schema.values) || {}
      const guard = (state && state.guard) || {}
      const helper = (state && state.helper) || {}
      const recent = (state && state.recent) || []
      const last = recent[0] || {}

      const helperLed = helper.online === true ? "on" : helper.online === false ? "bad" : "off"
      // 三态：未启用 / 已启用未就绪 / 就绪。
      // 之前只有 ready/未就绪两态，input.driver 关着时也显示"未就绪"，
      // 看起来像坏了，其实只是没开（默认关是故意的：装驱动要管理员权限）。
      const hidEnabled = String(getPath(values, "input.driver")) === "true"
      const hidOn = !!(guard.hid && guard.hid.ready)
      // 未启用优先：driver 关着时即使驱动装好了也不会被用到，显示"就绪"同样是误导
      const hidText = !hidEnabled ? "未启用" : (hidOn ? "就绪" : "未就绪")
      const hidLed = !hidEnabled ? "off" : (hidOn ? "on" : "bad")

      // 哪些分组当前会被跳过（总闸关掉时，组内项写进配置也不会生效）
      const skippedNote = (g) => {
        const off = (path) => getPath(values, path) === false
        if (g.key === "overlay" && off("overlay.enabled")) return "浮窗已关闭：overlay_* 命令会被直接跳过（配置照存，但不会执行）"
        if (g.key === "vision" && off("inject.enabled")) return "未开启自动注入：视觉流采集照常，但不会把结果推回会话"
        return null
      }

      const controlRow = (c) => {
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
        // compute.device 用大选块而不是下拉：4 个选项要同时看见，
        // 而且每个的代价不同（最快/兼容/需要额外包），下拉里只显示一个词没法比较。
        if (c.path === "compute.device") {
          const OPTS = [
            { v: "auto", name: "自动", sub: "有 GPU 就用" },
            { v: "cpu", name: "CPU", sub: "兼容优先" },
            { v: "gpu", name: "GPU", sub: "识别最快" },
            { v: "npu", name: "NPU", sub: "需额外包" },
          ]
          return h("div", { key: c.path, className: "sa-row col" },
            h("div", { className: "sa-row-top" }, h("span", { className: "sa-label" }, c.label)),
            c.desc ? h("div", { className: "sa-desc" }, c.desc) : null,
            // NPU 熔断时给出原因：人需要知道"为什么选了没生效"，而不是只看到值回不去
            // 选 npu 时给出本机的实测结论。这是固定事实（不是动态状态）：
            // Intel NPU 驱动在本机对任何模型都在 Level Zero 初始化阶段失败，
            // 连 4 节点的 Conv+Relu 全静态模型都编不过，重启系统也没用。
            (String(v) === "npu")
              ? h("div", { className: "sa-skipnote", style: { marginTop: "8px" } },
                  "本机 NPU 实测不可用：Intel 驱动在 Level Zero 初始化阶段报 ZE_RESULT_ERROR_INVALID_ARGUMENT " +
                  "（连 4 节点全静态模型都编不过，重启无效）。选 npu 会自动回退到 GPU，功能不受影响。" +
                  "详见 README「已知限制：Intel NPU」。")
              : null,
            h("div", { className: "sa-seg" },
              OPTS.map((o) =>
                h("button", {
                  key: o.v,
                  className: "sa-seg-item" + (String(v) === o.v ? " on" : ""),
                  disabled: busy,
                  onClick: () => patch(c.path, o.v),
                  title: o.sub,
                },
                  h("b", null, o.name),
                  h("em", null, o.sub),
                ),
              ),
            ),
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
      }

      const byGroup = new Map()
      for (const c of ((schema && schema.controls) || []).filter((x) => !x.hidden)) {
        const g = groupOf(c.path)
        if (!byGroup.has(g.key)) byGroup.set(g.key, { g, items: [] })
        byGroup.get(g.key).items.push(c)
      }
      const orderedGroups = [...GROUPS.map((g) => byGroup.get(g.key)), byGroup.get("other")].filter(Boolean)

      return h(
        "div",
        { className: "sa-root" },

        h("div", { className: "sa-head" },
          h("div", null,
            h("div", { className: "sa-title" }, "屏幕插件"),
            h("div", { className: "sa-sub" },
              schema && schema.updatedAt
                ? `状态台 · 已保存 ${String(schema.updatedAt).slice(11, 19)}`
                : "状态台 · 正在连接"),
          ),
          h("div", { className: "sa-actions" },
            h("span", { className: "sa-live" }, h("i"), h("span", null, "live")),
            h("button", { className: "sa-refresh", onClick: exportControl, disabled: busy, title: "把当前所有控制项导出成 JSON 文件（换机器 / 备份 / 分享一套调好的参数）" }, "导出"),
            h("button", { className: "sa-refresh", onClick: importControl, disabled: busy, title: "从 JSON 文件导入控制项：默认只覆盖文件里给出的键，不动本机其它设置" }, "导入"),
            h("button", { className: "sa-refresh", onClick: resetAll, disabled: busy, title: "所有控制项恢复到默认值" }, "恢复默认"),
            h("button", { className: "sa-refresh", onClick: load, disabled: busy }, "刷新"),
          ),
        ),

        h("div", { className: "sa-stats" },
          h(Stat, { label: "helper", value: helper.online === true ? "在线" : helper.online === false ? "离线" : "未知", led: helperLed, icon: "input" }),
          h(Stat, { label: "虚拟 HID", value: hidText, led: hidLed, icon: "overlay" }),
          h(Stat, {
            label: "上次动作",
            value: last.name ? String(last.name).replace(/^saperm_/, "") : "—",
            unit: last.ms ? last.ms + "ms" : "",
            led: last.ok === false ? "bad" : "off",
            icon: "perf",
          }),
        ),

        orderedGroups.length
          ? h("div", { className: "sa-groups" }, orderedGroups.map(({ g, items }) =>
              h("div", { key: g.key, className: "sa-group" },
                h("div", { className: "sa-ghead" },
                  h("span", { className: "sa-gicon" }, h(Icon, { name: g.key, size: 13 })),
                  h("span", { className: "sa-gtitle" }, g.title),
                  g.hint ? h("span", { className: "sa-ghint" }, g.hint) : null,
                  h("span", { className: "sa-gline" }),
                ),
                skippedNote(g) ? h("div", { className: "sa-skipnote" }, skippedNote(g)) : null,
                h("div", { className: "sa-card" }, items.map(controlRow)),
              ),
            ))
          : h("div", { className: "sa-groups" }, h("div", null, h("div", { className: "sa-skel" }), h("div", { className: "sa-skel" }))),

        // 最近动作：state.recent 里保留多条，之前只显示了第一条，看不出行为历史
        recent.length
          ? h("div", { className: "sa-group sa-recent" },
              h("div", { className: "sa-ghead" },
                h("span", { className: "sa-gicon" }, h(Icon, { name: "other", size: 13 })),
                h("span", { className: "sa-gtitle" }, "最近动作"),
                h("span", { className: "sa-ghint" },
                  (() => {
                    const shown = recent.filter((ev) => !evFilter || String(ev.name || "").toLowerCase().includes(evFilter.toLowerCase()))
                    return evCleared ? "已清空显示（刷新后回来）" : "显示 " + Math.min(shown.length, 8) + " / " + recent.length + " 条"
                  })(),
                ),
                h("input", {
                  className: "sa-evfilter", type: "text", placeholder: "筛选工具名…",
                  value: evFilter, onChange: (e) => setEvFilter(e.target.value),
                }),
                h("button", {
                  className: "sa-refresh sa-evactions", disabled: !recent.length,
                  onClick: () => setEvCleared((v) => !v),
                }, evCleared ? "显示" : "清空"),
                h("span", { className: "sa-gline" }),
              ),
              evCleared ? null : h("div", { className: "sa-card" },
                recent
                  .filter((ev) => !evFilter || String(ev.name || "").toLowerCase().includes(evFilter.toLowerCase()))
                  .slice(0, 8).map((ev, i) =>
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

        err ? h("div", { className: "sa-err" }, err) : null,
      )
    }

    function EntryIcon() {
      return h(
        "svg",
        { width: 18, height: 18, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.7, strokeLinecap: "round", strokeLinejoin: "round" },
        h("rect", { x: 3, y: 4.5, width: 18, height: 13, rx: 2 }),
        h("path", { d: "M9 20.5h6M12 17.5v3" }),
      )
    }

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
