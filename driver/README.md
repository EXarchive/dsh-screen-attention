# driver/ — 虚拟 HID 键鼠（设备管理器里真实存在的键盘/鼠标）

> 目的：让插件的输入注入走**真实硬件层**，而不是 `SendInput`。
> 一部分应用（游戏、远程桌面、严格 Raw Input、安全软件）会过滤 `SendInput`，
> 但不会过滤一个真的 HID 键盘/鼠标。

## 为什么是 HIDMaestro

这台机器上逐条排除过（2026-11-26）：

| 方案 | 结论 |
|---|---|
| Interception | 未签名驱动，需要 `testsigning`，且被反作弊识别（FACEIT 会禁） |
| libvirtualhid | 支持键鼠 + UMDF2，但**驱动要付费 license** |
| ViGEmBus | 签名的，但**只做手柄**，没有键鼠 |
| 自写 UMDF2 + VHF | 代码可行（`vhidkbd/` 是改造中的副本），但 WDK 的 VS 集成只支持 VS 2022，
本机是 VS 2026；补装 VS 2022 后 `wdksetup` 卡在"先卸载才能装新版" |
| **HIDMaestro v2.3.0** | ✅ **选定**：UMDF2 + 本机自签证书，不用 `testsigning`，不用重启 |

关键约束：**Secure Boot = True** → 未签名驱动装不上；开 `testsigning` 要关 Secure Boot（进 BIOS）。

## HIDMaestro 在这台机器上装了什么

| 项 | 值 |
|---|---|
| 驱动包 | `oem44.inf` = `hidmaestro.inf`（Class: HIDClass, v2.1.0.1716） |
| 签名者 | `HIDMaestroTestCert`（本机自签） |
| 证书位置 | `LocalMachine\TrustedPublisher` **和** `LocalMachine\Root`（到 2036） |
| SDK | `driver/hidmaestro/HIDMaestro.Core.dll`（4.4MB，**不进 git**） |
| 设备 | `HP USB keyboard`（`HID\HIDCLASS\…`）+ 对应鼠标，随进程存活 |

> 证书装进**本地信任链**就是它不需要 `testsigning` 的原因：签名链可信，验证直接过。

## 怎么用

```text
面板 →「输入」→ 勾「走虚拟 HID 设备（需装驱动）」
  或 control.json: {"input": {"driver": true}}
  → 插件启动 2.5s 后自动 hid_init，设备管理器出现键鼠
```

```text
saperm_hid({ action: 'init' | 'status' | 'key' | 'mouse' | 'dispose' })
saperm_hotkey({ keys: ['CTRL','Z'], driver: true })     # 走 HID，失败回退 SendInput
```

## 回滚（三步，都可逆）

```powershell
# 1) 移除虚拟设备 + 驱动包 + 证书（HIDMaestro 自带的卸载器最干净）
C:\Users\Administrator\PycharmProjects\dsh-screen-attention\driver\hidmaestro\HIDMaestroUninstall\HIDMaestroUninstall.exe

# 2) 若卸载器不在，手工删驱动包（oem44.inf 已在上面记下）
pnputil /delete-driver oem44.inf /uninstall /force

# 3) 手工清证书（可选，卸载器一般会做）
Get-ChildItem Cert:\LocalMachine\TrustedPublisher, Cert:\LocalMachine\Root |
  Where-Object { $_.Subject -match 'HIDMaestroTestCert' } | Remove-Item
```

插件侧回滚：把 `input.driver` 设回 `false`（默认值），注入自动走 `SendInput`，不需要卸驱动。

## 三个坑（踩过，写下来省时间）

1. **`SubmitKeyboard` 收的是 `ReadOnlySpan<HMKey>`**，不是 `byte[]` 也不是 `ReadOnlySpan<byte>`；
   `SubmitMouse` 收的是 `HMMouseState&`（ref struct）。
   → **span / ref struct 都不能装箱，反射调用一律失败**（第一版全反射，七个键全 FAIL）。
   必须编译期强绑定。签名可以用 `hid_api` 命令列出来：
   ```
   SubmitKeyboard(HMKeyModifiers modifiers, ReadOnlySpan<HMKey> keys)
   SubmitMouse(HMMouseState& state)
   HMMouseState 字段：Buttons / X / Y / Wheel / Pan（不是 DeltaX/DeltaY）
   ```
2. **helper 的 exe 路径别写死版本目录**：升级 target framework 后新 exe 永远用不上，
   表现为 `UNKNOWN_CMD: hid_init`。现在按 net10 → net9 顺序探测。
3. **不要引用 HIDMaestro 包里那份 `Microsoft.Windows.SDK.NET.dll`**：版本比 .NET SDK 自带的新，
   会撞 `NETSDK1148`。交给 SDK 提供。

## 授权

**MIT**。README 原文："HIDMaestro will never become paid, freemium, or Patreon early-access
paywalled. Free means free."（对应 §License）

## 目录说明

| 路径 | 内容 |
|---|---|
| `hidmaestro/` | 从 release 解出的 SDK 与工具（zip/dll 已 gitignore，可用下方 URL 重下） |
| `vhidkbd/` | **自写 UMDF2 驱动的改造副本**（照着微软 vhidmini2 改键盘+鼠标，未编译通过——被工具链堵住，留作备选） |
| `samples-src/` | 微软 `Windows-driver-samples/hid/vhidmini2` 原始示例（已 gitignore） |

重下 SDK：

```powershell
curl -L -o HIDMaestro.zip https://github.com/hifihedgehog/HIDMaestro/releases/download/v2.3.0/HIDMaestro-v2.3.0.zip
```
