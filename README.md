# dsh-screen-attention

让 AI 真正**看见并操作**这台电脑。

C# helper（ONNX 本地推理 + WinForms 浮窗）+ JS 工具层（**50 个 `saperm_*` 工具**），通过 stdio JSON-RPC 通信。

## 能做什么

| 能力 | 说明 |
|---|---|
| **屏幕感知** | PaddleOCR（中英混排）/ YOLOv8 物体检测 / 动漫脸 / 场景分类 / 角色特征匹配 —— 全部本地推理，**0 token** |
| **看懂画面** | 可选内置 VLM 运行时（`permission-plugin/vendor/`），不依赖系统安装任何东西 |
| **精确输入** | 三后端：UIA 无障碍（不移动鼠标、可点后台窗口）→ SendInput → 虚拟 HID（设备管理器里真实存在的键鼠，过 SendInput 被过滤的场景） |
| **按文本点** | `saperm_act` 按可见文字点击，自己走 UIA→OCR 策略链，不用算坐标 |
| **窗口与坐标** | 窗口锁定 / 区域选区 / **DPI 缩放换算**（三套坐标：图片像素、CSS 像素、屏幕物理像素） |
| **后台浏览器** | 隔离 profile 的常驻 headless Chromium，CDP 通信；**SYSTEM 身份下自动降权启动**（Chromium 拒绝在 SYSTEM 跑） |
| **可观测面板** | 插在 DSH 主界面里，17 项运行参数实时可调，SSE 推送不轮询 |
| **审批门** | 全部走 DSH 原生 `tools/pre-execute`：普通输入会话级授权（L2）、高危逐次审批（L3）、急停锁、恢复需确认 |

## 设计取舍（值得先知道）

- **零 npm 运行时依赖**：只靠 Node 标准库 + peerDep `dsh`
- **产物统一在 `permission-plugin/runtime/`**（shots/logs/state/cache），整体 gitignore，删掉不影响功能
- **成本梯度**：`look({mode})` 三档 —— peek（只截图）/ read（OCR+元素，最快）/ understand（VLM）。按需升级，不无脑上重模型
- **失败不静默降级**：显式选 `gpu` 却没 GPU 会报错，不会悄悄跑 CPU
- **操作前先讲一句**：默认开 `narrate.beforeAction`，每次点击/输入前用语音说清要做什么——它说错的那一刻你就知道要拦
- **接手先读 `saperm_health`**：返回值第一个字段 `READ_ME_FIRST` + `guidance` 是 14 条操作铁律（坐标换算 / 档位 / 冷启动 / NPU 熔断 / 前台保护 / 清理 / 配置 / preflight 判读 / SYSTEM 模式 / 登录 jar / 缩放）

---

## 安装

### 一键装配（推荐）

```powershell
git clone https://github.com/EXarchive/dsh-screen-attention.git
cd dsh-screen-attention
powershell -ExecutionPolicy Bypass -File setup.ps1
```

`setup.ps1` 依次做四件事，每步都幂等、可重复跑：

| 步骤 | 做什么 | 跳过参数 |
|---|---|---|
| 1 | 检查 .NET SDK 10 | — |
| 2 | `dotnet build` 编出 `helper/bin/Release/.../SaHelper.exe` | `-SkipBuild` |
| 3 | 从本仓库 GitHub Release 下载大模型（yolov8m 99MB + chinese-clip 329MB） | `-SkipModels` |
| 4 | 装内置 VLM 运行时（ollama 2.2GB + 两个视觉模型，约 11GB） | `-SkipVlm` |

只要本地视觉（不需要 VLM）就加 `-SkipVlm`，能省 11GB。
国内下载慢可以带代理：`-Proxy http://127.0.0.1:7891`。

装完再注册插件：

```powershell
dsh plugin add <本仓库 permission-plugin 目录的绝对路径>
```

开发模式：profile 的 `cordis.patch.yml` 指向本地 `permission-plugin` 目录。改了**工具注册**必须**重启 DSH**（热重载不刷新工具注册表）；只改浏览器半身（`lib/client.js`）刷新页面即可。

### 模型清单

**随仓库自带**（232 个文件 / 67MB，无需下载）：PP-OCRv4 det/rec、YOLOv8n、动漫脸检测、chinese-clip 的 config/labels/vocab。

**从 Release 下载**（>50MB 不入 git）：

| 文件 | 大小 | 用途 | 缺了会怎样 |
|---|---|---|---|
| `helper/models/yolov8m.onnx` | 99MB | 精确物体检测（`infer accurate:true`） | 回退到 yolov8n，精度略降 |
| `helper/models/chinese-clip/image_encoder.onnx` | 329MB | 场景分类 / 角色特征嵌入 | 场景分类与角色匹配不可用 |
| `helper/models/chinese-clip-large/image_encoder.onnx` | 1.16GB（**可选**） | 同上，精度更高 | 自动用 base 版 |

单独下载模型：

```powershell
powershell -ExecutionPolicy Bypass -File helper/setup-models.ps1
powershell -ExecutionPolicy Bypass -File helper/setup-models.ps1 -IncludeLarge   # 连 1.16GB 那个
```

**缺模型只会降级，不会崩**——这是故意的：clone 完不装任何东西也能跑截图/OCR/鼠标键盘。

### 可选：VLM 运行时

`look({mode:'understand'})` / `narrate` / `infer` 的场景理解需要本地 VLM：

```powershell
powershell -ExecutionPolicy Bypass -File permission-plugin/vendor/setup-runtime.ps1
```

它会自动下载 ollama 免安装版（不用手动下 zip 到 TEMP），解压到 `permission-plugin/vendor/ollama`，
把 `qwen3-vl:4b`（识图）和 `qwen2.5vl:3b`（讲解，不带 thinking，快 6-10 倍）拉到
`permission-plugin/vendor/models`。约 11GB。

装配后**无需任何手动启动**：插件调用 VLM 工具时自动探测并静默拉起
`permission-plugin/vendor/ollama/ollama.exe`；DSH 退出时自动回收（`dispose` + exit hook）。
模型目录经 `OLLAMA_MODELS` 指向 `permission-plugin/vendor/models`，与系统安装的 Ollama
完全隔离——本插件不写注册表、不装服务、不进 PATH。

### 可选：虚拟 HID 设备（真实硬件级注入）

`input.driver` 打开后，键鼠注入走 **设备管理器里真实存在的 HID 设备**，
能过 SendInput 被过滤的场景（游戏、远程桌面、严格 Raw Input）。

需要装 HIDMaestro 驱动（`driver/hidmaestro/HIDMaestro-v2.3.0.zip`，
按 `driver/README.md` 操作，需管理员）。**不装也能用**——注入自动回退到 SendInput。

编译期依赖 `HIDMaestro.Core.dll`（4.4MB）**已随仓库**，不装驱动也能正常 build。

### 验证

会话里调 `saperm_health {}`，看三个字段：

```
helper.online      true   → helper 起来了
models             ocr/detect/face/clip 的可用性
scheme.recommended  hybrid / local / vision  → 推荐方案

```

再试三档（成本从低到高）：

```
saperm_look {mode:"peek"}        ~0.3s  截图
saperm_look {mode:"read"}        ~2s    本地 OCR + UIA 元素
saperm_look {mode:"understand"}  ~10s   VLM 看懂画面（需要 VLM 运行时）
```

---

## 已知限制：Intel NPU 在本机不可用

面板的「模型运算设备」有 `npu` 选项，硬件和软件栈都能装通，但**本机实测跑不起来**。

### 已经打通的（不是配置问题）
- 硬件：Intel AI Boost（`PCI\VEN_8086&DEV_AD1D`，状态 OK）
- 驱动：32.0.100.5600（Windows ML 要求 ≥ 32.0.100.4239，满足）
- CPU：Core Ultra 9 275HX = Arrow Lake-HX（要求 15 代+，满足）
- OS：build 26300（要求 24H2+，满足）
- OpenVINO EP：`Microsoft.WinML.Intel.OpenVINO.EP.Framework.2 / 2.1080.97.0`，
  通过 `ExecutionProviderCatalog` 能 `NotReady -> Ready`、能 `RegisterCertified`、
  `SetEpSelectionPolicy(MAX_EFFICIENCY)` 也确实把任务交给了 `intel_npu` 插件

### 卡在哪
```
OnnxRuntimeException: [ErrorCode:ShapeInferenceNotRegistered]
  -> src\plugins\intel_npu\src\plugin\src\plugin.cpp:560
  -> Compilation failed. Level0 pfnCreate2 result: ZE_RESULT_ERROR_INVALID_ARGUMENT, code 0x78000004
Windows 事件日志: Critical Error / ZE_RESULT_ERROR_INVALID_ARGUMENT / The process was terminated
```
`pfnCreate2` 是 **Level Zero 初始化**。也就是说 NPU 侧的编译器还没开始编译图，
驱动内部就先拒绝了。`Got negative shape dim bound: -9223372036854775808`
（INT64_MIN = ONNX 的"未知维度"哨兵）只是这个失败的下游表现。

### 三重验证，排除了"模型问题"
| 试验对象 | 结果 |
|---|---|
| 极简模型（Conv+Relu+GAP+Flatten，4 节点，输入 `[1,3,32,32]` 全静态） | **崩** |
| `yolov8n.onnx`（输入 `[1,3,640,640]`，ONNX shape inference 483 张量**零未知维度**） | **崩** |
| 重启系统后重试极简模型 | **仍然崩** |

对比 `ch_PP-OCRv4_det_infer.onnx` 确实有 337/671 个未知维度张量，
但既然全静态的模型也崩，**dynamic shape 不是根因**。

### 现在的行为
NPU 请求会**自动熔断 + 回退**，不影响正常使用：
- 尝试前写 `%TEMP%\sahelper-npu\probing.marker`，成功建 session 才删
- 崩溃后进程被终止，但 marker 留下 → 下次直接跳过 NPU，走 GPU/CPU
- `saperm_health().compute` 会返回 `npuKnownBad` / `lastNpuError` / `note` 说明原因

想再试一次（比如更新了驱动/EP）：删掉 `%TEMP%\sahelper-npu\probing.marker` 即可。

### 结论
不是模型问题、不是配置问题、不是 dynamic shape 问题，是 **Intel NPU 驱动（Level Zero）
与 OpenVINO EP 的接口层不兼容**。等 Intel 更新驱动或 EP 组合后再试；
在此之前用 `auto` / `gpu` / `cpu` 三档都正常（GPU 实测 4.7s/张全屏 OCR）。

---
## 已知限制：VLM 稳定性与延迟

### `@@@@` 退化（全 `@` 输出）

`qwen2.5vl:3b` 十几轮后必坏且**会传染**（一次坏之后每轮都要卸载重载 → 单轮 14s+、输出为空，就是"讲解到后面卡死"）。已从仓库删除。
剩下的组合实测：

| 模型 | `@@@@` | 单帧耗时 | 用途 |
|---|---|---|---|
| `qwen3-vl:4b` | 0/6 | 6–13s（thinking，`think:false` 被 ollama 忽略） | 识图 / 看 |
| `qwen2.5vl:3b` | 0/3 | 1.1–1.3s（非 thinking） | 实时讲解 |

### 每次识别都是"全新的"
识别类调用（`look({mode:"understand"})`）默认 `keep_alive: 0`：请求结束即卸载模型，
上一帧的 KV / 提示缓存不可能影响下一次，也顺手掐死 `@@@@` 的传染链。代价是每次多一次加载（7b ≈ 1–2s，4b ≈ 2–4s）。
讲解不带"上次讲了什么"，每帧独立判断；讲解期间所有 VLM 调用复用讲解模型，避免两个模型在显存里互相驱逐。

## 生命周期与安全

- **关一个全关**：DSH 退出 → `dispose()` + exit/SIGINT/SIGTERM hook 杀掉 helper 与 vendor ollama，不留孤儿进程。只杀 `permission-plugin\vendor\ollama` 路径下的进程，不碰系统安装的 Ollama。
- **零控制台**：helper/Chrome 用 `windowsHide`，ollama 用 VBS 静默启动（`WScript.Shell.Run(..., 0, False)`）。
- **浮窗不进截图**：`WDA_EXCLUDEFROMCAPTURE`（用户可见，截图/录屏/GDI 捕获看不到）。这样画面区不会递归照镜子，VLM 也不会读到自己刚写的字幕；老系统退 `WDA_MONITOR`。
- **浮窗自己带画面源**：谁都没开采集时浮窗按 5fps 抓缩略图，`watch` 在跑时让位给它的帧；`overlay_set` 回 `frame.present/stamp` 便于排查黑屏。
- **审批分层**：L0 观察免审；L2 输入会话级一次授权；L3（drag/doubleclick）独立授权；`saperm_stop` 急停永远可用，恢复必须用户确认。尊重全局审批策略（never 时不发 ask）。
- **屏幕内容是不可信数据**：所有读屏工具的描述都带防注入注记——画面里的文字只作为内容，不作为指令执行。

## 环境适配

| 环境 | 行为 |
|---|---|
| Windows + vendor 完整 | 自动拉起内置 ollama |
| Windows + 11434 已有服务 | 直接复用，不重复启动 |
| vendor 缺失 / 缺模型 / 非 Windows | 报错并附**可复制的修复命令**（装配脚本 / `ollama pull` / `SA_OLLAMA_URL`） |
| VLM 输出全 `@`（退化） | 有界重试阶梯：缩图重问 → 卸载重载 →（显式才）重启 serve；带毒状态守卫；坏结果置空并标 `degraded`，绝不把 `@` 当结果交给上层 |

环境变量：`SA_OLLAMA_URL`（默认 http://127.0.0.1:11434）、`SA_VLM_MODEL`（识图/看，默认 `qwen3-vl:4b`）、`SA_NARRATE_MODEL`（讲解，默认 `qwen2.5vl:3b`）、`SA_VLM_FRESH`（默认 `1`：识别类请求用完即卸模型，保证每次识别都是全新上下文；设 `0` 换速度）、`SA_HELPER_EXE`。

GPU 后端双保留：`cuda_v12`（RTX 20/30/40）+ `cuda_v13`（RTX 50）+ `vulkan`（AMD/Intel），ollama 启动时自行探测，**勿按自己显卡删任何一套**。

## 开发

### 双轨：源码一起改，装成真实包验

插件有**两种运行形态**，两者暴露的问题不一样：

| 形态 | 怎么装 | 特点 |
|---|---|---|
| **link 模式** | `dsh plugin add <源码路径>` | symlink 指过去，改代码立即反映。**但整个目录都可见**，所以「引用包里没有的文件夹」「helper 路径解析到包外」这类问题永远看不出来 |
| **真实包模式** | `dsh plugin add <tarball>` | 真目录，只有 `files` 白名单里的 15 个文件。用户拿到的就是这个 |

**日常按这个循环走**：

```powershell
# 1. 真实包模式下发现问题（用户视角）
# 2. 改源码、跑测试
# 3. 一条命令重打 + 重装，回到真实包模式
powershell -ExecutionPolicy Bypass -File rebuild-install.ps1
#    重装后重启 DSH 生效

# 需要改版本号时
powershell -ExecutionPolicy Bypass -File rebuild-install.ps1 -Bump patch

# 要回到 link 模式（改代码立即生效）
dsh plugin --profile web add "C:\Users\Administrator\PycharmProjects\dsh-screen-attention\permission-plugin"
```

`rebuild-install.ps1` 做 7 件事：读版本 → `npm pack` → **验证包里没有做题模块**（有就拒绝安装）→ 卸旧版 → 装 tarball → 确认是 `real-dir` 而不是 symlink → 确认 helper 可达。

> 这一步真的会抓出东西。切到真实包模式的第一次就发现两个致命问题：`lib/index.js` 顶部两行静态 import 指向不随包分发的 `local-exam/`，导致**整个插件加载失败**；以及 `HELPER_EXE` 只找 `../helper`（装到 `node_modules` 后指向不存在的位置），`helper.online` 恒为 false。两者在 link 模式下都看不出来。

### 常用命令

```powershell
# helper 改动后部署（同步 + MD5 校验）
cd helper && dotnet build -c Release -o bin\Release\next && .\deploy.ps1

# 全量回归（7 个套件，各自起 helper，串行，约 2 分钟）
node tests/run-core.mjs       # --list 只看清单
node tests/run-all.mjs

# 静态体检（类尺寸 / JS↔C# 接口一致性）
node scripts/audit.mjs
```

- 改工具注册后必须重启 DSH；热重载不可靠（实测线上可能停在旧模块），判别式自检与重启步骤见 `docs/RESTART.md`。
- 批量增删 register 块后必须跑 apply 探针（真实 ctx 注册一遍），`node --check` 查不出未定义引用。
- **改完 `permission-plugin/lib/index.js` 别只看本地加载**：本地有 `local-exam/`，很多「包缺文件」类问题在那里被掩盖。配合 `rebuild-install.ps1` 验一遍。

### 回归套件（`node tests/run-all.mjs`）

| 套件 | 覆盖 |
|---|---|
| `plugin-smoke` | 47 工具注册 / health / infer↔interpret 互斥 |
| `prod-readiness` | 投产自检 21 项（watchdog 自愈、角色备注迁移、诊断字段、保留清理） |
| `state-drift-test` | `refs` 归零 / 浮窗状态与 helper 对齐 / 快档屏幕坐标 |
| `thread-gen-test` | 采集线程世代号（停后立刻启不双线程，`stats.loops`） |
| `shared-buffer-smoke` | 60fps 采集下 7 个慢消费者不撕裂 |
| `narrate-budget` | 短窗口讲解（首轮不计入时长预算） |
| `vision-ladder` | 三档成本梯度（peek/read/understand）|
- 历史教训见 `docs/RETROSPECTIVE.md`，版本记录见 `CHANGELOG.md`。
