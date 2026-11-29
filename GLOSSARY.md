# GLOSSARY — 屏幕插件（dsh-screen-attention）

> 术语与**接口约定**。只放"说什么/怎么叫"，不放实现细节。
> 实现看 `permission-plugin/lib/`，决策记录看 `docs/adr/`。

## 实体

| 术语 | 指什么 |
|---|---|
| **插件** | `permission-plugin`（DSH 插件本体，注册 63 个 `saperm_*` / `exam_*` 工具） |
| **helper** | `SaHelper.exe`（C# 原生执行器，NDJSON over stdin/stdout；插件通过它做一切原生动作） |
| **L0 / L2 / L3** | 工具的风险等级：观察免审 / 普通输入（会话级授权）/ 高危输入（每次首调授权） |
| **焦点流** | AI 注意力账本（`saperm_focus`）：记录"此刻在看哪里"，人拖框指定或 AI 上次看过的区域 |
| **成本梯度** | 看一次的三档成本：`peek`（截图）/ `read`（OCR+元素）/ `understand`（VLM） |
| **目标级动作** | `saperm_act`：按可见文本定位并操作，多策略重试 + 自我验证，不存坐标 |
| **锚点** | `out/status/anchors.json`：记录"哪个目标用哪条策略成功"，**只记策略不记坐标** |
| **收件箱** | `out/status/inbox.jsonl`：插件 → AI 的持久消息通道（AI 不在场也不丢） |
| **虚拟 HID** | HIDMaestro 建的**设备管理器里真实存在的**键盘/鼠标（UMDF2 + 本机自签证书） |
| **注入后端** | 三种：`uia`（后台 Invoke，不动鼠标）→ `native`（SendInput）→ `driver`（虚拟 HID） |
| **强/弱证据** | 强 = 业务真值（`expect` 文本、UIA 状态）；弱 = 画面变化（返回里标 `weak:true`） |
| **档位（level）** | 性能档位：`极速` / `快速` / `完整`。一个滑块同时写 `turbo` + `localModel.*` 三个字段，因为它们是同一条降级链，独立开关看不出关系 |
| **总闸 `turbo`** | 最省模式：跳过 VLM 与场景分析，只用截图 + 本地 OCR；打开时 `look({mode:'auto'})` 直接降 `read`，返回 `why: 'turbo-skips-vlm'` |
| **控制项（CTL_SCHEMA）** | 面板上的开关/滑块/下拉。schema 只有一份（`status-server.mjs`），面板与插件都从它渲染/校验 |
| **跳过（skipped）** | 命令因控制面关闭而不执行，返回 `{ok:false, skipped:true, reason:'…'}`。**跳过时不要改任何状态**（曾把 `overlayOpen` 污染成 true） |
| **运算设备（compute.device）** | ONNX 推理跑在哪：`auto` / `cpu` / `gpu` / `npu`。经环境变量 `SA_ONNX_DEVICE` 传给 helper，由 `Providers.CreateSession` 强制执行器。**显式选择绝不静默降级**——要 NPU 却没有 OpenVINO/QNN 包时必须报错，而不是悄悄跑 CPU |
| **执行器（EP）** | onnxruntime 的 ExecutionProvider。本机可用 `DmlExecutionProvider`（DirectML，核显/独显通用）+ `CPUExecutionProvider`；TensorRT/CUDA/OpenVINO/QNN 取决于装的 nuget 包 |

## 参数命名约定

时间类参数**只允许这三种**，新加工具必须遵守：

| 名字 | 语义 | 例 |
|---|---|---|
| `ms` | 时长（毫秒） | `holdMs` 的通用形态 |
| `timeoutMs` | 超时上限（毫秒） | 单次等待上限 |
| `sec` | 时长（秒，只用于人写的配置项） | `ttlSec` |

**语义前缀 + 单位后缀**，如 `reportEveryMs`、`shotEveryMs`、`minInjectMs`。

### 历史别名（保留兼容，不要在新工具里用）

| 旧名 | 等价 | 出处 |
|---|---|---|
| `intervalMs` / `periodMs` / `streamMs` | `ms`（周期） | 视觉流、讲解循环 |
| `maxMs` / `budgetMs` | `timeoutMs` | locate、calibrate |
| `waitMs` / `waitForMs` | `timeoutMs` | 页面渲染等待 |
| `seconds` | `sec` | observe_task、narrate |
| `ttlSec` | `sec` | 收件箱、焦点条目 |
| `holdMs` | 保持时长（毫秒） | click / press / hid |

> 为什么保留而不改名：工具参数是给 AI 用的**稳定接口**，改名会静默破坏既有调用。
> 约定管的是"新代码"，存量按上表映射。

## 返回形状约定

| 情况 | 形状 |
|---|---|
| 成功 | `{ ok: true, ...payload }`（`ok` 缺省视为 true 的地方会写明） |
| 失败（统一） | `{ ok: false, reason, error, tool, hint }` |
| `reason` 取值 | `timeout` · `helper-offline` · `bad-args` · `threw` · 工具自定义（如 `not-activated`） |
| 证据分级 | 强证据用 `verifiedBy: 'expect:...'`；弱证据必须带 `weak: true` |
| 图片 | 一律 `{ path, rect, tokens }`，不内联 base64 |

## 名字与功能的对应（踩过坑，钉住）

| 名字 | 是 | 不是 |
|---|---|---|
| `saperm_focus` | 焦点流（读/写 AI 注意力区域） | ~~激活窗口~~（那是 `saperm_activate`） |
| `saperm_look` | 三档统一入口（peek/read/understand） | ~~只有 VLM~~ |
| `saperm_act` | 目标级动作（按文本，不传坐标） | ~~坐标点击~~ |
| `saperm_hid` | 虚拟 HID 设备管理 | ~~隐藏窗口~~ |
| ~~`saperm_see` / `saperm_vision`~~ | **已删除**（v1.22 并入 `saperm_look`：peek=截图、read=OCR+元素、understand=VLM） | — |
