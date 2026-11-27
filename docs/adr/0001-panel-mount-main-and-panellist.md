# 0001. 面板挂到 `main` + `sidebar.panellist` 两个 slot

日期：2026-11-28
状态：已采纳

## 背景

插件需要一个"人随时能看到、能改"的控制面板。前后试了三个挂载点，前两个都不可用：

| 尝试 | 挂载点 | 结果 |
| --- | --- | --- |
| 1 | `shell.overlay` | 渲染成浮动按钮 + iframe，是浮层不是界面 |
| 2 | `settings.general.item` | DSH web 根本没有可见的设置页入口，用户走不到 |
| 3 | `main` + `sidebar.panellist` | 左侧导航出现入口，点开是原生 React 面板 |

第 1、2 次失败的直接原因：**在猜 slot 名**。DSH 文档（`<dsh>/docs/subsystems/slots.zh.md`）第一段就写着
"向未声明 slot 注册，或重复声明其他 entry 已拥有的 child，都会在插件激活时失败"——注册到不存在的 slot
不会报错给用户看，只会静默什么都不发生。

## 决定

面板正文与导航入口分别注册，用同一个 id 关联：

```js
const PANEL_ID = 'screen-attention'
ctx.slots.inject('main', () =>
  ctx.slots.register({ name: 'main', key: PANEL_ID }, () => h(Panel)))
ctx.slots.inject('sidebar.panellist', () =>
  ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 55, label: () => '屏幕插件' }, EntryIcon))
```

`main` + `key` 是面板正文，`sidebar.panellist` + `id` 是左侧导航那一行。
写法照官方 `dsh-client-ui-schedule` 的产物抄，不是自己发明的。

## 后果

- 用户从左侧导航「屏幕插件」进入，占满可用区域，可滚动。
- 加新 slot 时**先读 `docs/subsystems/slots.zh.md`**，再用反引号正则从 `*.zh.md` 抽出全部 slot key，
  最后去对应官方包的 `lib/client.js` 里找注册示例。禁止猜。
- 改面板 UI 不必重启 DSH：`scripts/preview-panel.mjs` 用假 React 把真实 `client.js` 渲成 HTML，
  CSS 直接从源码抽出（不会和真样式漂），Edge `--headless` 截图肉眼检查。
  这条路径抓到过两个"整块内容不可见"的真 bug（入场动画 `both` + delay 停在 `opacity:0`；
  `var(--sa-fg): inherit` 当渐变颜色 + `color:transparent` 导致文字隐形）。
