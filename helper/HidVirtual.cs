// HidVirtual.cs — 真实 HID 设备注入（HIDMaestro UMDF2 驱动）
//
// 为什么要这一层：SendInput 发出的输入在系统里是"软件注入"，一部分应用会过滤掉
// （游戏、远程桌面、部分安全软件、Raw Input 严格模式）。HIDMaestro 创建的是
// **设备管理器里真实存在的 HID 键盘/鼠标**（UMDF2 + 本机自签证书，不需要 testsigning），
// 应用看到的是"真硬件在按键/移动"。
//
// 设计：
//   · 懒初始化：第一次真正需要时才装驱动/建设备（装驱动要管理员，会弹一次）
//   · 失败一律回退 SendInput（HidVirtual.Ready=false），绝不让注入整个坏掉
//   · 键盘按 HID 用法码（Usage ID）发；鼠标按相对位移发
using System;
using System.Collections.Generic;
using System.Threading;

namespace SaHelper
{
    public static class HidVirtual
    {
        public static bool Ready { get; private set; }
        public static string LastError { get; private set; }
        public static string KeyboardProfile { get; private set; }
        public static string MouseProfile { get; private set; }

        static object _ctx;
        static object _kbd;
        static object _mouse;

        const string DefaultKeyboard = "hp-usb-keyboard";
        const string DefaultMouse = "logitech-usb-optical-mouse";

        /// <summary>创建虚拟键盘/鼠标。已就绪时直接返回。</summary>
        public static bool Ensure(string keyboardProfile = null, string mouseProfile = null)
        {
            if (Ready) return true;
            try
            {
                var ctxType = FindType("HIDMaestro.HMContext");
                if (ctxType == null) { LastError = "HIDMaestro.Core 未加载"; return false; }

                _ctx = Activator.CreateInstance(ctxType);
                Call(_ctx, "LoadDefaultProfiles");
                Call(_ctx, "InstallDriver");

                KeyboardProfile = keyboardProfile ?? DefaultKeyboard;
                MouseProfile = mouseProfile ?? DefaultMouse;

                _kbd = CreateController(KeyboardProfile);
                _mouse = CreateController(MouseProfile);

                Ready = _kbd != null || _mouse != null;
                if (!Ready) LastError = "控制器创建失败（profile 名可能不对）";
                return Ready;
            }
            catch (Exception e)
            {
                LastError = (e.InnerException ?? e).Message;
                Ready = false;
                return false;
            }
        }

        static object CreateController(string profileId)
        {
            var profile = Call(_ctx, "GetProfile", profileId);
            if (profile == null) { LastError = "找不到 profile: " + profileId; return null; }
            return Call(_ctx, "CreateController", profile);
        }

        /// <summary>键盘：按下/抬起一组 HID 用法码（modifier 由 usage 0xE0-0xE7 表达）</summary>
        public static bool SubmitKeys(IEnumerable<byte> usages)
        {
            if (!Ready && !Ensure()) return false;
            try
            {
                var list = new List<byte>(usages);
                // SubmitKeyboard(ReadOnlySpan<byte> usages) 或 (byte[] usages)
                var m = FindMethod(_kbd, "SubmitKeyboard", list.Count);
                if (m == null)
                {
                    // 退化签名：SubmitKeyboard(byte modifier, byte[] keys)
                    var arr = list.ToArray();
                    byte mod = 0;
                    var keys = new List<byte>();
                    foreach (var u in arr) { if (u >= 0xE0 && u <= 0xE7) mod |= (byte)(1 << (u - 0xE0)); else keys.Add(u); }
                    var m2 = FindMethod(_kbd, "SubmitKeyboard", 1 + keys.Count);
                    if (m2 == null) { LastError = "SubmitKeyboard 签名不匹配"; return false; }
                    var ps2 = m2.GetParameters();
                    var args2 = new object[ps2.Length];
                    args2[0] = mod;
                    var rest = keys.ToArray();
                    for (int i = 1; i < ps2.Length; i++) args2[i] = i - 1 < rest.Length ? rest[i - 1] : (byte)0;
                    m2.Invoke(_kbd, args2);
                    return true;
                }
                var ps = m.GetParameters();
                var args = new object[ps.Length];
                var arrIn = list.ToArray();
                for (int i = 0; i < ps.Length; i++) args[i] = arrIn;
                m.Invoke(_kbd, args);
                return true;
            }
            catch (Exception e) { LastError = (e.InnerException ?? e).Message; return false; }
        }

        /// <summary>鼠标：相对位移 + 按钮位（bit0 左 / bit1 右 / bit2 中）+ 滚轮</summary>
        public static bool SubmitMouse(int dx, int dy, int buttons = 0, int wheel = 0)
        {
            if (!Ready && !Ensure()) return false;
            try
            {
                var stType = FindType("HIDMaestro.HMMouseState");
                if (stType == null) { LastError = "HMMouseState 类型缺失"; return false; }
                var st = Activator.CreateInstance(stType);
                SetMember(st, "DeltaX", dx);
                SetMember(st, "DeltaY", dy);
                SetMember(st, "Wheel", wheel);
                SetMember(st, "Buttons", buttons);
                var m = FindMethod(_mouse, "SubmitMouse", 1);
                if (m == null) { LastError = "SubmitMouse 签名不匹配"; return false; }
                m.Invoke(_mouse, new object[] { st });
                return true;
            }
            catch (Exception e) { LastError = (e.InnerException ?? e).Message; return false; }
        }

        public static void Dispose()
        {
            try { (_kbd as IDisposable)?.Dispose(); } catch { }
            try { (_mouse as IDisposable)?.Dispose(); } catch { }
            try { (_ctx as IDisposable)?.Dispose(); } catch { }
            _kbd = null; _mouse = null; _ctx = null; Ready = false;
        }

        // ── 反射小工具：SDK 是 net10 编译的，用反射调用可以避免编译期强绑定签名 ---
        static Type FindType(string fullName)
        {
            foreach (var asm in AppDomain.CurrentDomain.GetAssemblies())
            {
                try { var t = asm.GetType(fullName); if (t != null) return t; } catch { }
            }
            try { return Type.GetType(fullName + ", HIDMaestro.Core"); } catch { return null; }
        }

        static object Call(object obj, string method, params object[] args)
        {
            if (obj == null) return null;
            var t = obj.GetType();
            var mi = args == null || args.Length == 0
                ? t.GetMethod(method, Type.EmptyTypes)
                : FindMethod(t, method, args.Length);
            if (mi == null) throw new MissingMethodException(t.Name + "." + method);
            return mi.Invoke(obj, args);
        }

        static System.Reflection.MethodInfo FindMethod(object obj, string name, int argCount)
            => obj == null ? null : FindMethod(obj.GetType(), name, argCount);

        static System.Reflection.MethodInfo FindMethod(Type t, string name, int argCount)
        {
            foreach (var m in t.GetMethods())
            {
                if (m.Name != name) continue;
                if (m.GetParameters().Length == argCount) return m;
            }
            return null;
        }

        static void SetMember(object obj, string name, object value)
        {
            var t = obj.GetType();
            var p = t.GetProperty(name);
            if (p != null && p.CanWrite) { p.SetValue(obj, Convert.ChangeType(value, p.PropertyType)); return; }
            var f = t.GetField(name);
            if (f != null) { f.SetValue(obj, Convert.ChangeType(value, f.FieldType)); }
        }
    }
}
