// HidVirtual.cs — 真实 HID 设备注入（HIDMaestro UMDF2 驱动）
//
// 为什么要这一层：SendInput 发出的输入在系统里是"软件注入"，一部分应用会过滤掉
// （游戏、远程桌面、部分安全软件、Raw Input 严格模式）。HIDMaestro 创建的是
// **设备管理器里真实存在的 HID 键盘/鼠标**（UMDF2 + 本机自签证书，不需要 testsigning），
// 应用看到的是"真硬件在按键/移动"。实测设备管理器出现：
//   HP USB keyboard   Keyboard  OK  HID\HIDCLASS\1&74102611&0&0000
//
// 关键约束（反射走不通，必须编译期强绑定）：
//   SubmitKeyboard(HMKeyModifiers, ReadOnlySpan<byte>)   ← span 不能装箱
//   SubmitMouse(HMMouseState&)                            ← ref struct 不能装箱
//
// 设计：懒初始化；任何失败都返回 false 并记 LastError，调用方回退 SendInput。
using System;
using System.Collections.Generic;
using System.Threading;
using HIDMaestro;

namespace SaHelper
{
    public static class HidVirtual
    {
        public static bool Ready { get; private set; }
        public static string LastError { get; private set; }
        public static string KeyboardProfile { get; private set; }
        public static string MouseProfile { get; private set; }

        static HMContext _ctx;
        static HMController _kbd;
        static HMController _mouse;

        const string DefaultKeyboard = "hp-usb-keyboard";
        const string DefaultMouse = "logitech-usb-optical-mouse";

        /// <summary>创建虚拟键盘/鼠标。已就绪时直接返回。首次会装驱动（需要管理员）。</summary>
        public static bool Ensure(string keyboardProfile = null, string mouseProfile = null)
        {
            if (Ready) return true;
            try
            {
                if (_ctx == null)
                {
                    _ctx = new HMContext();
                    _ctx.LoadDefaultProfiles();
                    _ctx.InstallDriver();
                }

                KeyboardProfile = string.IsNullOrEmpty(keyboardProfile) ? DefaultKeyboard : keyboardProfile;
                MouseProfile = string.IsNullOrEmpty(mouseProfile) ? DefaultMouse : mouseProfile;

                _kbd = Create(KeyboardProfile);
                _mouse = Create(MouseProfile);

                Ready = _kbd != null || _mouse != null;
                if (!Ready && LastError == null) LastError = "控制器创建失败（profile 名可能不对）";
                return Ready;
            }
            catch (Exception e)
            {
                LastError = (e.InnerException ?? e).Message;
                Ready = false;
                return false;
            }
        }

        static HMController Create(string profileId)
        {
            try
            {
                var p = _ctx.GetProfile(profileId);
                if (p == null) { LastError = "找不到 profile: " + profileId; return null; }
                return _ctx.CreateController(p);
            }
            catch (Exception e) { LastError = "创建 " + profileId + " 失败: " + (e.InnerException ?? e).Message; return null; }
        }

        /// <summary>把一组 HID usage 设成"当前按下的键"（HID 报告是状态式，不是事件式）</summary>
        public static bool SubmitKeys(IEnumerable<byte> usages)
        {
            if (!Ready && !Ensure()) return false;
            if (_kbd == null) { LastError = "键盘控制器缺失"; return false; }
            try
            {
                var keys = new List<HMKey>();
                HMKeyModifiers mods = HMKeyModifiers.None;
                foreach (var u in usages)
                {
                    // 0xE0-0xE7 是修饰键，必须放进 modifiers 而不是 keys 数组
                    if (u >= 0xE0 && u <= 0xE7) mods |= (HMKeyModifiers)(1 << (u - 0xE0));
                    else keys.Add((HMKey)u);
                }
                _kbd.SubmitKeyboard(mods, keys.ToArray());
                return true;
            }
            catch (Exception e) { LastError = (e.InnerException ?? e).Message; return false; }
        }

        /// <summary>敲一下：按下 → 保持 holdMs → 全抬起</summary>
        public static bool TapKeys(IEnumerable<byte> usages, int holdMs = 30)
        {
            var list = new List<byte>(usages);
            if (!SubmitKeys(list)) return false;
            Thread.Sleep(holdMs > 0 ? Math.Min(holdMs, 5000) : 30);
            return SubmitKeys(Array.Empty<byte>());
        }

        /// <summary>鼠标：X/Y 是相对位移（profile 是相对鼠标），Buttons 位掩码，Wheel 滚轮</summary>
        public static bool SubmitMouse(int dx, int dy, int buttons = 0, int wheel = 0)
        {
            if (!Ready && !Ensure()) return false;
            if (_mouse == null) { LastError = "鼠标控制器缺失"; return false; }
            try
            {
                var st = new HMMouseState
                {
                    X = dx,
                    Y = dy,
                    Wheel = wheel,
                    Buttons = (HMMouseButtons)buttons,
                };
                _mouse.SubmitMouse(in st);
                return true;
            }
            catch (Exception e) { LastError = (e.InnerException ?? e).Message; return false; }
        }

        public static void Dispose()
        {
            try { _kbd?.Dispose(); } catch { }
            try { _mouse?.Dispose(); } catch { }
            try { _ctx?.Dispose(); } catch { }
            _kbd = null; _mouse = null; _ctx = null; Ready = false;
        }

        /// <summary>
        /// VK → HID Usage ID（USB HID Usage Tables, Keyboard/Keypad page 0x07）。
        /// 真实 HID 键盘发的是 usage ID，不是 Windows 虚拟键码，必须转。
        /// </summary>
        public static byte? VkToUsage(ushort vk)
        {
            if (vk >= 0x41 && vk <= 0x5A) return (byte)(0x04 + (vk - 0x41));   // A-Z
            if (vk >= 0x31 && vk <= 0x39) return (byte)(0x1E + (vk - 0x31));   // 1-9
            if (vk == 0x30) return 0x27;                                        // 0
            if (vk >= 0x70 && vk <= 0x7B) return (byte)(0x3A + (vk - 0x70));   // F1-F12
            if (vk >= 0x61 && vk <= 0x69) return (byte)(0x59 + (vk - 0x61));   // Numpad1-9
            switch (vk)
            {
                case 0x0D: return 0x28;   // Enter
                case 0x1B: return 0x29;   // Esc
                case 0x08: return 0x2A;   // Backspace
                case 0x09: return 0x2B;   // Tab
                case 0x20: return 0x2C;   // Space
                case 0xBD: return 0x2D;   // - _
                case 0xBB: return 0x2E;   // = +
                case 0xDB: return 0x2F;   // [ {
                case 0xDD: return 0x30;   // ] }
                case 0xDC: return 0x31;   // \ |
                case 0xBA: return 0x33;   // ; :
                case 0xDE: return 0x34;   // ' "
                case 0xC0: return 0x35;   // ` ~
                case 0xBC: return 0x36;   // , <
                case 0xBE: return 0x37;   // . >
                case 0xBF: return 0x38;   // / ?
                case 0x14: return 0x39;   // CapsLock
                case 0x2C: return 0x46;   // PrintScreen
                case 0x91: return 0x47;   // ScrollLock
                case 0x13: return 0x48;   // Pause
                case 0x2D: return 0x49;   // Insert
                case 0x24: return 0x4A;   // Home
                case 0x21: return 0x4B;   // PageUp
                case 0x2E: return 0x4C;   // Delete
                case 0x23: return 0x4D;   // End
                case 0x22: return 0x4E;   // PageDown
                case 0x27: return 0x4F;   // Right
                case 0x25: return 0x50;   // Left
                case 0x28: return 0x51;   // Down
                case 0x26: return 0x52;   // Up
                case 0x90: return 0x53;   // NumLock
                case 0x6F: return 0x54;   // Numpad /
                case 0x6A: return 0x55;   // Numpad *
                case 0x6D: return 0x56;   // Numpad -
                case 0x6B: return 0x57;   // Numpad +
                case 0x60: return 0x62;   // Numpad 0
                case 0x6E: return 0x63;   // Numpad .
                case 0x10: case 0xA0: return 0xE1;   // Shift（无左右时按左）
                case 0x11: case 0xA2: return 0xE0;   // Ctrl
                case 0x12: case 0xA4: return 0xE2;   // Alt
                case 0xA1: return 0xE5;   // RightShift
                case 0xA3: return 0xE4;   // RightCtrl
                case 0xA5: return 0xE6;   // RightAlt
                case 0x5B: return 0xE3;   // LeftWin
                case 0x5C: return 0xE7;   // RightWin
                default: return null;
            }
        }

        /// <summary>自省：列出可用 API（诊断用）</summary>
        public static string[] DescribeApi()
        {
            var lines = new List<string>();
            try
            {
                if (!Ready && !Ensure()) lines.Add("ensure-failed: " + LastError);
                lines.Add("ready=" + Ready + " kbd=" + (_kbd != null) + " mouse=" + (_mouse != null));
                lines.Add("keyboardProfile=" + KeyboardProfile + " mouseProfile=" + MouseProfile);
                if (_kbd != null)
                    lines.Add("HMController: SubmitKeyboard(HMKeyModifiers, ReadOnlySpan<byte>) / SubmitMouse(HMMouseState&)");
            }
            catch (Exception e) { lines.Add("error: " + (e.InnerException ?? e).Message); }
            return lines.ToArray();
        }
    }
}
