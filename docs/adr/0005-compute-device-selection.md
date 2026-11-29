# 0005. 模型运算设备：三种选择、显式不降级、NPU 熔断

日期：2026-11-28
状态：已采纳

## 背景

ONNX 推理要跑在 CPU / GPU / NPU 上，但三者的可用性、失败模式、性能差异完全不同：

- CPU 永远可用，但慢（本机实测全屏 OCR 19.8s）
- GPU 走 DirectML（DX12），本机最快（4.7s）
- NPU 需要 Windows ML 在运行时下发 OpenVINO EP，本机**硬件就位但驱动跑不了**

而且失败方式差别很大：CPU/GPU 失败是抛异常，NPU 失败是**驱动 fatal error 直接终止进程**。
如果统一按"抛异常"处理，NPU 会把整个 helper 拖死。

## 决定

### 1. 四档：`auto` / `cpu` / `gpu` / `npu`，唯一入口 `Providers.CreateSession`

| 选择 | 行为 |
|---|---|
| `auto` | TensorRT → CUDA → DirectML → CPU 依次尝试 |
| `cpu` | 只用 CPUExecutionProvider |
| `gpu` | 只试 GPU 类 EP，**全不可用就抛错** |
| `npu` | Windows ML 的 `SetEpSelectionPolicy(MAX_EFFICIENCY)`，失败则回退 |

### 2. 显式选择**绝不静默降级**

用户选了 `gpu` 却没有 GPU，必须报错并说明缺什么，而不是悄悄跑 CPU。
理由：静默降级会让人以为在用 GPU，实际慢十倍，比直接报错难查得多。

这条规则在 `PaddleOcr.CreateSession` 的 catch 里也有体现：
只有 `Providers.Requested == "auto"` 才允许 fallback 到 CPU，显式选择必须把错误抛上去。

### 3. NPU 必须熔断，不能用 try/catch

实测本机 NPU 失败形态：
```
Level0 pfnCreate2 result: ZE_RESULT_ERROR_INVALID_ARGUMENT, code 0x78000004
Windows 事件日志: Critical Error / Description: The process was terminated
```

**进程被 OS 直接终止**，`catch` 完全无效，代码里记不住任何东西。所以用**磁盘 marker**：

```
尝试前写 %TEMP%\sahelper-npu\probing.marker
成功建 session 后删除
启动时 marker 还在 = 上次崩在这 → 直接跳过 NPU，走回退链
```

这是唯一能跨进程记住"上次崩了"的通道。

### 4. 设备号可指定（`SA_DML_DEVICE`），但默认值经实测已最优

多 GPU 机器上 DML 默认选 device 0。实测本机：

| device | 全屏 OCR |
|---|---|
| **0（默认）** | **4.7s** |
| 1 | 7.6–16.8s |
| 2 | 5.0s |

所以不改成"自动挑最快"——那需要每次都测速，成本高于收益。默认 0，需要时用环境变量覆盖。

### 5. 状态必须人可见

`npu` 选了不生效时，人需要知道**为什么**，否则只会看到"值改了没效果"。所以：
- `saperm_health().compute` 返回 `device` / `backend` / `epName` / `npuOk` / `npuKnownBad` / `winml` / `lastNpuError` / `note`
- 面板选 `npu` 时直接显示橙色告警条
- README 有「已知限制：Intel NPU」一节，含三重验证的完整证据

## 后果

- 本机推荐 `auto`（等价于 GPU/DirectML，4.7s/张全屏 OCR）。
- NPU 选项保留但会熔断，不影响正常使用；驱动/EP 更新后删 marker 可重试一次。
- 新增设备（比如将来 AMD 的 XDNA、Qualcomm 的 Hexagon）只需在 `Providers.CreateSession`
  加一个分支 + 在 `CTL_SCHEMA` 的 options 里加一项，UI 与 health 自动跟上。

## 相关文档

- https://learn.microsoft.com/en-us/windows/ai/new-windows-ml/initialize-execution-providers
- https://learn.microsoft.com/en-us/windows/ai/new-windows-ml/select-execution-providers
