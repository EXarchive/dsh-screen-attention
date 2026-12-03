using System.Diagnostics;
using SaHelper;   // HidVirtual（虚拟 HID 键鼠）
using System.Drawing;
using System.Drawing.Imaging;
using System.Drawing.Drawing2D;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;
using System.Text.Json;

// ============ P/Invoke: GDI capture ============
static class Gdi
{
    [DllImport("user32.dll")] public static extern IntPtr GetDC(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);
    [DllImport("user32.dll")] public static extern int GetSystemMetrics(int idx);
    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("gdi32.dll")] public static extern int GetDeviceCaps(IntPtr hdc, int nIndex);

    public static void EnablePerMonitorDpi()
    {
        try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; } catch { }
        try { SetProcessDPIAware(); } catch { }
    }

    public static int ScreenW()
    {
        IntPtr dc = GetDC(IntPtr.Zero);
        int pw = dc != IntPtr.Zero ? GetDeviceCaps(dc, 118) : 0;
        if (dc != IntPtr.Zero) Gdi.ReleaseDC(IntPtr.Zero, dc);
        int sm = GetSystemMetrics(0);
        return Math.Max(pw, sm);
    }

    public static int ScreenH()
    {
        IntPtr dc = GetDC(IntPtr.Zero);
        int ph = dc != IntPtr.Zero ? Gdi.GetDeviceCaps(dc, 117) : 0;
        if (dc != IntPtr.Zero) Gdi.ReleaseDC(IntPtr.Zero, dc);
        int sm = GetSystemMetrics(1);
        return Math.Max(ph, sm);
    }
    [DllImport("gdi32.dll")] public static extern IntPtr CreateCompatibleDC(IntPtr hdc);
    [DllImport("gdi32.dll")] public static extern IntPtr CreateCompatibleBitmap(IntPtr hdc, int w, int h);
    [DllImport("gdi32.dll")] public static extern IntPtr SelectObject(IntPtr hdc, IntPtr obj);
    [DllImport("gdi32.dll")] public static extern bool BitBlt(IntPtr dst, int dx, int dy, int w, int h, IntPtr src, int sx, int sy, uint rop);
    [DllImport("gdi32.dll")] public static extern bool StretchBlt(IntPtr dst, int dx, int dy, int dw, int dh, IntPtr src, int sx, int sy, int sw, int sh, uint rop);
    [DllImport("gdi32.dll")] public static extern int SetStretchBltMode(IntPtr hdc, int mode);
    [DllImport("gdi32.dll")] public static extern int GetDIBits(IntPtr hdc, IntPtr bmp, uint start, uint lines, byte[] data, ref BITMAPINFOHEADER bi, uint usage);
    [DllImport("gdi32.dll")] public static extern bool DeleteObject(IntPtr o);
    [DllImport("gdi32.dll")] public static extern bool DeleteDC(IntPtr hdc);

    [StructLayout(LayoutKind.Sequential)]
    public struct BITMAPINFOHEADER
    {
        public uint biSize; public int biWidth, biHeight; public ushort biPlanes, biBitCount;
        public uint biCompression, biSizeImage; public int biXPelsPerMeter, biYPelsPerMeter;
        public uint biClrUsed, biClrImportant;
    }

    public static volatile bool LastSecureDesktop = false;
    public static long PrivacyRedactedCount = 0;
    static readonly object PrivLock = new object();
    static List<string> _privacyKeywords = InitPrivacyKeywords();
    static List<Rectangle> _cachedPrivRects = new List<Rectangle>();
    static long _privCacheTick = 0;

    static List<string> InitPrivacyKeywords()
    {
        var list = new List<string> { "1Password", "KeePass", "Bitwarden", "凭据管理器", "Windows 安全中心", "__SA_PRIVACY_TEST__" };
        string env = Environment.GetEnvironmentVariable("SA_PRIVACY_TITLES");
        if (!string.IsNullOrWhiteSpace(env))
        {
            foreach (var p in env.Split(new[] { ',', ';' }, StringSplitOptions.RemoveEmptyEntries))
            {
                string s = p.Trim();
                if (s.Length > 0 && !list.Contains(s, StringComparer.OrdinalIgnoreCase)) list.Add(s);
            }
        }
        return list;
    }

    public static string[] GetPrivacyKeywords() { lock (PrivLock) return _privacyKeywords.ToArray(); }

    static List<Rectangle> GetPrivacyRects()
    {
        long now = Environment.TickCount64;
        lock (PrivLock)
        {
            if (now - _privCacheTick < 200) return _cachedPrivRects;
            _privCacheTick = now;
            var rects = new List<Rectangle>();
            var kws = _privacyKeywords.ToArray();
            if (kws.Length == 0) { _cachedPrivRects = rects; return rects; }
            Win.EnumWindows((h, p) =>
            {
                if (!Win.IsWindowVisible(h) || Win.IsIconic(h)) return true;
                var sb = new StringBuilder(256);
                Win.GetWindowText(h, sb, 256);
                string title = sb.ToString();
                if (string.IsNullOrEmpty(title)) return true;
                for (int i = 0; i < kws.Length; i++)
                {
                    if (title.IndexOf(kws[i], StringComparison.OrdinalIgnoreCase) >= 0)
                    {
                        if (Win.GetWindowRect(h, out var r) && r.R > r.L && r.B > r.T)
                            rects.Add(new Rectangle(r.L, r.T, r.R - r.L, r.B - r.T));
                        break;
                    }
                }
                return true;
            }, IntPtr.Zero);
            _cachedPrivRects = rects;
            return rects;
        }
    }

    public static void RedactRect(byte[] buf, int bw, int bh, int capX, int capY, Rectangle winRect)
    {
        int x0 = Math.Max(0, winRect.X - capX), y0 = Math.Max(0, winRect.Y - capY);
        int x1 = Math.Min(bw, winRect.Right - capX), y1 = Math.Min(bh, winRect.Bottom - capY);
        if (x1 <= x0 || y1 <= y0) return;
        for (int py = y0; py < y1; py++)
        {
            int rowOff = py * bw * 4;
            for (int px = x0; px < x1; px++)
            {
                int off = rowOff + px * 4;
                buf[off] = 24; buf[off + 1] = 24; buf[off + 2] = 24; buf[off + 3] = 255;
            }
        }
        System.Threading.Interlocked.Increment(ref PrivacyRedactedCount);
    }

    // capture virtual screen region into top-down BGRA buffer (with C10 SecureDesktop tolerance & B14 Privacy Mask)
    // ==== 采集资源复用（60fps 关键）：DC / 位图 / 输出缓冲按尺寸缓存，避免每帧 ~16MB 的分配与 GDI 重建 ====
    static IntPtr _capMem = IntPtr.Zero, _capBmp = IntPtr.Zero, _capOld = IntPtr.Zero;
    static int _capW, _capH;
    static byte[] _capBuf = Array.Empty<byte>();
    // 快档采集（StretchBlt 小图）走的是独立缓冲，必须按 scale 映射后再遮蔽，
    // 否则 overlay 预览与运动检测会看到未遮蔽的密码管理器画面（隐私承诺失效）。
    static void ApplyPrivacyScaled(byte[] buf, int bw, int bh, int capX, int capY, double scale)
    {
        var privRects = GetPrivacyRects();
        if (privRects.Count == 0) return;
        for (int i = 0; i < privRects.Count; i++)
        {
            var r = privRects[i];
            int x0 = (int)Math.Floor((r.X - capX) * scale), y0 = (int)Math.Floor((r.Y - capY) * scale);
            int x1 = (int)Math.Ceiling((r.Right - capX) * scale), y1 = (int)Math.Ceiling((r.Bottom - capY) * scale);
            x0 = Math.Max(0, x0); y0 = Math.Max(0, y0); x1 = Math.Min(bw, x1); y1 = Math.Min(bh, y1);
            if (x1 <= x0 || y1 <= y0) continue;
            for (int py = y0; py < y1; py++)
            {
                int rowOff = py * bw * 4;
                for (int px = x0; px < x1; px++)
                {
                    int off = rowOff + px * 4;
                    buf[off] = 24; buf[off + 1] = 24; buf[off + 2] = 24; buf[off + 3] = 255;
                }
            }
            System.Threading.Interlocked.Increment(ref PrivacyRedactedCount);
        }
    }


    /// <summary>
    /// 把「帧坐标」矩形映射回「屏幕坐标」。
    /// 快档采集（intervalMs ≤ 20）走 CaptureSmallParallel(0.4)：帧是 0.4× 缩小图，
    /// 但所有消费者（overlay 红框、interpret 抓取区、change 事件）都按屏幕坐标用。
    /// 不映射的表现：报出来的变化框只有实面积的 40%，还贴在左上角。
    /// </summary>
    public static Rectangle FrameRectToScreen(Rectangle r, int frameW, int frameH)
    {
        int sw = ScreenW(), sh = ScreenH();
        if (frameW <= 0 || frameH <= 0 || (frameW == sw && frameH == sh)) return r;
        double kx = (double)sw / frameW, ky = (double)sh / frameH;
        return new Rectangle(
            (int)Math.Round(r.X * kx), (int)Math.Round(r.Y * ky),
            Math.Max(1, (int)Math.Round(r.Width * kx)), Math.Max(1, (int)Math.Round(r.Height * ky)));
    }

    static readonly object CapLock = new object();

    public static (byte[] buf, int w, int h) Capture(int x, int y, int w, int h)
    {
        lock (CapLock)
        {
        w = Math.Max(1, w); h = Math.Max(1, h);
        IntPtr dc = GetDC(IntPtr.Zero);
        if (dc == IntPtr.Zero) { LastSecureDesktop = true; return (new byte[w * h * 4], w, h); }
        if (_capMem == IntPtr.Zero || _capW != w || _capH != h)
        {
            if (_capBmp != IntPtr.Zero) { try { SelectObject(_capMem, _capOld); } catch { } DeleteObject(_capBmp); _capBmp = IntPtr.Zero; }
            if (_capMem != IntPtr.Zero) { DeleteDC(_capMem); _capMem = IntPtr.Zero; }
            _capMem = CreateCompatibleDC(dc);
            _capBmp = CreateCompatibleBitmap(dc, w, h);
            _capOld = SelectObject(_capMem, _capBmp);
            _capW = w; _capH = h;
            _capBuf = new byte[w * h * 4];
        }
        bool ok = BitBlt(_capMem, 0, 0, w, h, dc, x, y, 0x00CC0020); // SRCCOPY
        var bi = new BITMAPINFOHEADER { biSize = 40, biWidth = w, biHeight = -h, biPlanes = 1, biBitCount = 32, biCompression = 0 };
        int lines = ok ? GetDIBits(_capMem, _capBmp, 0, (uint)h, _capBuf, ref bi, 0) : 0;
        ReleaseDC(IntPtr.Zero, dc);
        var buf = _capBuf;
        LastSecureDesktop = !ok || lines <= 0;
        if (!LastSecureDesktop)
        {
            var privRects = GetPrivacyRects();
            for (int i = 0; i < privRects.Count; i++) RedactRect(buf, w, h, x, y, privRects[i]);
        }
        return (buf, w, h);
        }
    }

    // ==== 高速采集：StretchBlt 直接从屏幕 DC 缩放到小位图，跳过 16MB 全屏中间缓冲 ====
    static IntPtr _sMem = IntPtr.Zero, _sBmp = IntPtr.Zero, _sOld = IntPtr.Zero;
    static int _sW, _sH;
    static byte[] _sBuf = Array.Empty<byte>();

    static readonly object SmallLock = new object();

    public static (byte[] buf, int w, int h) CaptureSmall(int x, int y, int w, int h, double scale)
    {
        lock (SmallLock)
        {
            int dw = Math.Max(1, (int)Math.Round(w * scale));
            int dh = Math.Max(1, (int)Math.Round(h * scale));
            IntPtr dc = GetDC(IntPtr.Zero);
            if (dc == IntPtr.Zero) { LastSecureDesktop = true; return (new byte[dw * dh * 4], dw, dh); }
            if (_sMem == IntPtr.Zero || _sW != dw || _sH != dh)
            {
                if (_sBmp != IntPtr.Zero) { try { SelectObject(_sMem, _sOld); } catch { } DeleteObject(_sBmp); _sBmp = IntPtr.Zero; }
                if (_sMem != IntPtr.Zero) { DeleteDC(_sMem); _sMem = IntPtr.Zero; }
                _sMem = CreateCompatibleDC(dc);
                _sBmp = CreateCompatibleBitmap(dc, dw, dh);
                _sOld = SelectObject(_sMem, _sBmp);
                _sW = dw; _sH = dh;
                _sBuf = new byte[dw * dh * 4];
            }
            SetStretchBltMode(_sMem, 3); // COLORONCOLOR：最近邻缩放，比 HALFTONE 快数倍
            bool ok = StretchBlt(_sMem, 0, 0, dw, dh, dc, x, y, w, h, 0x00CC0020);
            var bi = new BITMAPINFOHEADER { biSize = 40, biWidth = dw, biHeight = -dh, biPlanes = 1, biBitCount = 32, biCompression = 0 };
            int lines = ok ? GetDIBits(_sMem, _sBmp, 0, (uint)dh, _sBuf, ref bi, 0) : 0;
            ReleaseDC(IntPtr.Zero, dc);
            LastSecureDesktop = !ok || lines <= 0;
            if (!LastSecureDesktop) ApplyPrivacyScaled(_sBuf, dw, dh, x, y, scale);
            return (_sBuf, dw, dh);
        }
    }

    // ==== 并行采集：上下半屏两条流各用独立 DC/位图/锁，接近翻倍吞吐 ====
    static readonly object SL0 = new object(), SL1 = new object();
    static readonly IntPtr[] _slotMem = new IntPtr[2];
    static readonly IntPtr[] _slotBmp = new IntPtr[2];
    static readonly IntPtr[] _slotOld = new IntPtr[2];
    static readonly int[] _slotW = new int[2];
    static readonly int[] _slotH = new int[2];
    static readonly byte[][] _slotBuf = new byte[2][];
    static byte[] _parBuf;

    static (byte[] buf, int w, int h) CaptureSmallSlot(int slot, int x, int y, int w, int h, double scale)
    {
        lock (slot == 0 ? SL0 : SL1)
        {
            int dw = Math.Max(1, (int)Math.Round(w * scale));
            int dh = Math.Max(1, (int)Math.Round(h * scale));
            IntPtr dc = GetDC(IntPtr.Zero);
            if (dc == IntPtr.Zero) { LastSecureDesktop = true; return (new byte[dw * dh * 4], dw, dh); }
            if (_slotMem[slot] == IntPtr.Zero || _slotW[slot] != dw || _slotH[slot] != dh)
            {
                if (_slotBmp[slot] != IntPtr.Zero) { try { SelectObject(_slotMem[slot], _slotOld[slot]); } catch { } DeleteObject(_slotBmp[slot]); _slotBmp[slot] = IntPtr.Zero; }
                if (_slotMem[slot] != IntPtr.Zero) { DeleteDC(_slotMem[slot]); _slotMem[slot] = IntPtr.Zero; }
                _slotMem[slot] = CreateCompatibleDC(dc);
                _slotBmp[slot] = CreateCompatibleBitmap(dc, dw, dh);
                _slotOld[slot] = SelectObject(_slotMem[slot], _slotBmp[slot]);
                _slotW[slot] = dw; _slotH[slot] = dh;
                _slotBuf[slot] = new byte[dw * dh * 4];
            }
            SetStretchBltMode(_slotMem[slot], 3);
            bool ok = StretchBlt(_slotMem[slot], 0, 0, dw, dh, dc, x, y, w, h, 0x00CC0020);
            var bi = new BITMAPINFOHEADER { biSize = 40, biWidth = dw, biHeight = -dh, biPlanes = 1, biBitCount = 32, biCompression = 0 };
            int lines = ok ? GetDIBits(_slotMem[slot], _slotBmp[slot], 0, (uint)dh, _slotBuf[slot], ref bi, 0) : 0;
            ReleaseDC(IntPtr.Zero, dc);
            LastSecureDesktop = !ok || lines <= 0;
            if (!LastSecureDesktop) ApplyPrivacyScaled(_slotBuf[slot], dw, dh, x, y, scale);
            return (_slotBuf[slot], dw, dh);
        }
    }

    public static (byte[] buf, int w, int h) CaptureSmallParallel(int w, int h, double scale)
    {
        int half = h / 2;
        byte[] b0 = null, b1 = null; int w0 = 0, h0 = 0, w1 = 0, h1 = 0;
        var t0 = System.Threading.Tasks.Task.Run(() => { var r = CaptureSmallSlot(0, 0, 0, w, half, scale); b0 = r.buf; w0 = r.w; h0 = r.h; });
        var t1 = System.Threading.Tasks.Task.Run(() => { var r = CaptureSmallSlot(1, 0, half, w, h - half, scale); b1 = r.buf; w1 = r.w; h1 = r.h; });
        System.Threading.Tasks.Task.WaitAll(t0, t1);
        if (b0 == null || b1 == null) return (new byte[w * h * 4], w, h);
        int total = b0.Length + b1.Length;
        if (_parBuf == null || _parBuf.Length != total) _parBuf = new byte[total];
        Buffer.BlockCopy(b0, 0, _parBuf, 0, b0.Length);
        Buffer.BlockCopy(b1, 0, _parBuf, b0.Length, b1.Length);
        return (_parBuf, w0, h0 + h1);
    }

    // capture + optional scale (StretchBlt HALFTONE), returns top-down BGRA
    public static (byte[] buf, int w, int h) CaptureScaled(int x, int y, int w, int h, double scale)
    {
        var (src, sw, sh) = Capture(x, y, w, h);
        if (Math.Abs(scale - 1.0) < 0.01) return (src, sw, sh);
        int dw = Math.Max(1, (int)Math.Round(sw * scale));
        int dh = Math.Max(1, (int)Math.Round(sh * scale));
        return (ScaleBuffer(src, sw, sh, dw, dh), dw, dh);
    }

    /// <summary>
    /// 抓一份**调用方独占**的画面。推理类消费者（OCR/检测/CLIP/动漫脸/JPEG 编码）要跑几十到几千毫秒，
    /// 期间采集线程会继续用 Gdi.Capture 覆写共享 _capBuf —— 同尺寸（全屏）时就是同一块内存，
    /// 读到撕裂帧的表现是"OCR 结果时好时坏、偶尔串行错乱"，极难复现。
    /// 这里在锁内克隆一份，成本 16MB 一次，只给慢消费者用；快路径（运动差分、FrameHub 立即拷贝）保持零拷贝。
    /// </summary>
    public static (byte[] buf, int w, int h) CaptureOwn(int x, int y, int w, int h)
    {
        lock (CapLock)
        {
            var (buf, bw, bh) = Capture(x, y, w, h);   // 同一线程重入锁，安全
            return (ReferenceEquals(buf, _capBuf) ? (byte[])buf.Clone() : buf, bw, bh);
        }
    }

    /// <summary>缩放版独占抓图（screenshot 编码 JPEG 前用）。</summary>
    public static (byte[] buf, int w, int h) CaptureScaledOwn(int x, int y, int w, int h, double scale)
    {
        var (buf, bw, bh) = CaptureOwn(x, y, w, h);
        if (Math.Abs(scale - 1.0) < 0.01) return (buf, bw, bh);
        int dw = Math.Max(1, (int)Math.Round(bw * scale));
        int dh = Math.Max(1, (int)Math.Round(bh * scale));
        return (ScaleBuffer(buf, bw, bh, dw, dh), dw, dh);
    }

    [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hwnd, IntPtr hdc, uint flags);

    /// <summary>
    /// 抓窗口自身内容，不依赖它在屏幕上是否可见。
    /// PrintWindow + PW_RENDERFULLCONTENT(0x2)：对**被遮挡**的窗口有效（DWM 会渲染离屏内容）；
    /// 最小化窗口通常拿不到，所以调用方要先 SW_SHOWNOACTIVATE 恢复（不抢焦点）再抓。
    /// </summary>
    public static (byte[] buf, int w, int h, bool ok) PrintWindowCapture(IntPtr hwnd)
    {
        if (hwnd == IntPtr.Zero || !Win.IsWindow(hwnd)) return (null, 0, 0, false);
        Win.RECT r;
        if (!Win.GetWindowRect(hwnd, out r)) return (null, 0, 0, false);
        int w = r.R - r.L, hh = r.B - r.T;
        if (w < 8 || hh < 8 || w > 8000 || hh > 8000) return (null, 0, 0, false);

        IntPtr dc = GetDC(IntPtr.Zero);
        IntPtr mem = CreateCompatibleDC(dc);
        IntPtr bmp = CreateCompatibleBitmap(dc, w, hh);
        IntPtr old = SelectObject(mem, bmp);
        bool ok = PrintWindow(hwnd, mem, 2);   // PW_RENDERFULLCONTENT
        var buf = new byte[w * hh * 4];
        var bi = new BITMAPINFOHEADER { biSize = 40, biWidth = w, biHeight = -hh, biPlanes = 1, biBitCount = 32, biCompression = 0 };
        GetDIBits(mem, bmp, 0, (uint)hh, buf, ref bi, 0);
        SelectObject(mem, old); DeleteObject(bmp); DeleteDC(mem); ReleaseDC(IntPtr.Zero, dc);
        return (buf, w, hh, ok);
    }



    /// <summary>把已有的 BGRA buffer 缩放到目标尺寸（HALFTONE）。用于"先高分辨率打分、再缩到格子尺寸留帧"。</summary>
    public static byte[] ScaleBuffer(byte[] src, int sw, int sh, int dw, int dh)
    {
        IntPtr dc = GetDC(IntPtr.Zero);
        IntPtr smem = CreateCompatibleDC(dc), dmem = CreateCompatibleDC(dc);
        IntPtr sbmp = CreateCompatibleBitmap(dc, sw, sh), dbmp = CreateCompatibleBitmap(dc, dw, dh);
        IntPtr sOld = SelectObject(smem, sbmp), dOld = SelectObject(dmem, dbmp);
        var bi = new BITMAPINFOHEADER { biSize = 40, biWidth = sw, biHeight = -sh, biPlanes = 1, biBitCount = 32, biCompression = 0 };
        SetDIBits(smem, sbmp, 0, (uint)sh, src, ref bi, 0);
        SetStretchBltMode(dmem, 4); // HALFTONE
        StretchBlt(dmem, 0, 0, dw, dh, smem, 0, 0, sw, sh, 0x00CC0020);
        var outBuf = new byte[dw * dh * 4];
        var bo = new BITMAPINFOHEADER { biSize = 40, biWidth = dw, biHeight = -dh, biPlanes = 1, biBitCount = 32, biCompression = 0 };
        GetDIBits(dmem, dbmp, 0, (uint)dh, outBuf, ref bo, 0);
        SelectObject(smem, sOld); SelectObject(dmem, dOld);
        DeleteObject(sbmp); DeleteObject(dbmp);
        DeleteDC(smem); DeleteDC(dmem); ReleaseDC(IntPtr.Zero, dc);
        return outBuf;
    }

    [DllImport("gdi32.dll")] public static extern int SetDIBits(IntPtr hdc, IntPtr bmp, uint start, uint lines, byte[] data, ref BITMAPINFOHEADER bi, uint usage);
}

// ============ P/Invoke: GDI+ JPEG encode (system gdiplus.dll, no NuGet) ============
static class GdiPlus
{
    [StructLayout(LayoutKind.Sequential)] public struct StartupInput { public uint Version; public IntPtr Callback; public bool NoThread; public bool NoCodecs; }
    [DllImport("gdiplus.dll")] public static extern int GdiplusStartup(out IntPtr token, ref StartupInput input, out IntPtr output);
    [DllImport("gdiplus.dll")] public static extern void GdiplusShutdown(IntPtr token);
    [DllImport("gdiplus.dll")] public static extern int GdipCreateBitmapFromHBITMAP(IntPtr hbm, IntPtr hpal, out IntPtr bitmap);
    [DllImport("gdiplus.dll", CharSet = CharSet.Unicode)] public static extern int GdipSaveImageToFile(IntPtr image, string filename, ref Guid clsid, IntPtr encParams);
    [DllImport("gdiplus.dll")] public static extern int GdipDisposeImage(IntPtr image);

    static readonly Guid JpegClsid = new Guid("{557CF401-1A04-11D3-9A73-0000F81EF32E}");

    public static byte[] EncodeJpeg(byte[] bgra, int w, int h, string tmpFile)
    {
        IntPtr dc = Gdi.GetDC(IntPtr.Zero);
        IntPtr mem = Gdi.CreateCompatibleDC(dc);
        IntPtr bmp = Gdi.CreateCompatibleBitmap(dc, w, h);
        IntPtr old = Gdi.SelectObject(mem, bmp);
        var bi = new Gdi.BITMAPINFOHEADER { biSize = 40, biWidth = w, biHeight = -h, biPlanes = 1, biBitCount = 32, biCompression = 0 };
        Gdi.SetDIBits(mem, bmp, 0, (uint)h, bgra, ref bi, 0);

        var input = new StartupInput { Version = 1 };
        IntPtr token, output;
        int st = GdiplusStartup(out token, ref input, out output);
        IntPtr image;
        int hr = GdipCreateBitmapFromHBITMAP(bmp, IntPtr.Zero, out image);
        int saveHr = -1;
        if (hr == 0) { var clsid = JpegClsid; saveHr = GdipSaveImageToFile(image, tmpFile, ref clsid, IntPtr.Zero); GdipDisposeImage(image); }
        if (st == 0) GdiplusShutdown(token);

        Gdi.SelectObject(mem, old);
        Gdi.DeleteObject(bmp); Gdi.DeleteDC(mem); Gdi.ReleaseDC(IntPtr.Zero, dc);
        bool dirWritable = false;
        try { var p = tmpFile + ".probe"; File.WriteAllText(p, "x"); File.Delete(p); dirWritable = true; } catch { }
        if (hr != 0 || saveHr != 0 || !File.Exists(tmpFile)) throw new Exception("jpeg encode failed st=" + st + " hr=" + hr + " saveHr=" + saveHr + " dirWritable=" + dirWritable + " path=" + tmpFile);
        var bytes = File.ReadAllBytes(tmpFile);
        File.Delete(tmpFile);
        return bytes;
    }
}

// ============ P/Invoke: input / windows / idle / hotkey ============
static class Win
{
    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
    [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx, dy; public uint data, flags, time; public IntPtr extra; }
    [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort vk, scan; public uint flags, time; public IntPtr extra; }
    // Windows INPUT 是 40 字节 union（x64）：type + padding + max(MOUSEINPUT 32B, KEYBDINPUT 24B)
    [StructLayout(LayoutKind.Explicit)]
    public struct INPUT
    {
        [FieldOffset(0)] public uint type;
        [FieldOffset(8)] public MOUSEINPUT mi;
        [FieldOffset(8)] public KEYBDINPUT ki;
    }
    [StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO { public uint cbSize, dwTime; }
    public delegate bool EnumProc(IntPtr h, IntPtr p);

    [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint n, INPUT[] inputs, int size);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
    [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO p);
    [DllImport("kernel32.dll")] public static extern uint GetTickCount();
    [DllImport("winmm.dll")] public static extern uint timeBeginPeriod(uint p);
    [DllImport("winmm.dll")] public static extern uint timeEndPeriod(uint p);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr p);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h, int attr, out int val, int size);
    [DllImport("user32.dll", SetLastError = true)] public static extern bool RegisterHotKey(IntPtr hWnd, int id, uint mods, uint vk);
    [DllImport("user32.dll")] public static extern bool UnregisterHotKey(IntPtr hWnd, int id);
    [DllImport("user32.dll", SetLastError = true)] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int x, int y, int cx, int cy, uint uFlags);
    public const uint SWP_NOSIZE = 0x0001, SWP_NOMOVE = 0x0002, SWP_NOACTIVATE = 0x0010, SWP_SHOWWINDOW = 0x0040;
    public static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
    public static readonly IntPtr HWND_NOTOPMOST = new IntPtr(-2);

    // 把窗口置顶到最高层（防其他置顶窗口抢占）；HWND_TOPMOST + NOACTIVATE + 不改尺寸位置
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    static extern bool SetWindowDisplayAffinity(IntPtr hWnd, uint dwAffinity);

    /// <summary>
    /// 把窗口从"屏幕捕获"里摘出去（用户仍能看到，截图/录屏/GDI BitBlt 看不到）。
    /// 为什么需要：浮窗是给用户看的 HUD，如果它自己出现在截屏里，
    ///   ① 画面区会递归照镜子（浮窗里套浮窗）；
    ///   ② VLM/讲解读到的是自己的字幕，而不是用户真正在看的东西。
    /// WDA_EXCLUDEFROMCAPTURE(0x11) 需要 Win10 2004+；老系统退到 WDA_MONITOR(0x01)，
    /// 那时浮窗在截图里是黑的（同样避免污染识别结果）。
    /// </summary>
    public static uint SetCaptureExcluded(IntPtr hwnd)
    {
        try
        {
            if (hwnd == IntPtr.Zero) return 0;
            const uint WDA_EXCLUDEFROMCAPTURE = 0x00000011;
            const uint WDA_MONITOR = 0x00000001;
            if (SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE)) return WDA_EXCLUDEFROMCAPTURE;
            if (SetWindowDisplayAffinity(hwnd, WDA_MONITOR)) return WDA_MONITOR;
        }
        catch { }
        return 0;
    }
    public static void RaiseTopmost(IntPtr hwnd)
    {
        if (hwnd == IntPtr.Zero) return;
        try { SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW); } catch { }
    }
    [DllImport("user32.dll")] public static extern int GetMessage(out MSG msg, IntPtr hWnd, uint min, uint max);
    [DllImport("user32.dll")] public static extern bool TranslateMessage(ref MSG msg);
    [DllImport("user32.dll")] public static extern IntPtr DispatchMessage(ref MSG msg);
    // 窗口激活
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
    [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
    [DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr h, bool altTab);
    [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
    [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
    // 剪贴板
    [DllImport("user32.dll", SetLastError = true)] public static extern bool OpenClipboard(IntPtr h);
    [DllImport("user32.dll")] public static extern bool CloseClipboard();
    [DllImport("user32.dll")] public static extern bool EmptyClipboard();
    [DllImport("user32.dll")] public static extern IntPtr GetClipboardData(uint fmt);
    [DllImport("user32.dll")] public static extern IntPtr SetClipboardData(uint fmt, IntPtr mem);
    [DllImport("kernel32.dll")] public static extern IntPtr GlobalAlloc(uint flags, UIntPtr bytes);
    [DllImport("kernel32.dll")] public static extern IntPtr GlobalLock(IntPtr h);
    [DllImport("kernel32.dll")] public static extern bool GlobalUnlock(IntPtr h);
    [DllImport("kernel32.dll")] public static extern IntPtr GlobalFree(IntPtr h);
    [StructLayout(LayoutKind.Sequential)] public struct MSG { public IntPtr hwnd; public uint message; public IntPtr wParam, lParam; public uint time; public POINT pt; }

    public static readonly int INPUT_SIZE = Marshal.SizeOf(typeof(INPUT));
    public static uint Now() => GetTickCount();
    public static uint IdleMs()
    {
        var li = new LASTINPUTINFO { cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO)) };
        GetLastInputInfo(ref li);
        return GetTickCount() - li.dwTime;
    }

    static void Send(INPUT[] a) { if (SendInput((uint)a.Length, a, INPUT_SIZE) != a.Length) throw new Exception("SendInput failed, err=" + Marshal.GetLastWin32Error()); }

    public static void MouseMove(int x, int y)
    {
        // MOUSEEVENTF_ABSOLUTE 要求 dx/dy 归一化到 0..65535
        int sw = Gdi.ScreenW(), sh = Gdi.ScreenH();
        int dx = sw > 0 ? (int)(x * 65536.0 / sw) : 0;
        int dy = sh > 0 ? (int)(y * 65536.0 / sh) : 0;
        var a = new INPUT[1];
        a[0].type = 0; a[0].mi.dx = dx; a[0].mi.dy = dy; a[0].mi.flags = 0x8001; // ABSOLUTE|MOVE
        Send(a);
    }
    // holdMs：按下与抬起之间的保持时间。0 → 使用默认 25ms（真实点击约 80~120ms，过快会被 DirectInput 类应用忽略）
    public static void MouseButton(uint down, uint up, int clicks = 1, int holdMs = 0)
    {
        int hold = holdMs > 0 ? Math.Min(holdMs, 10000) : 25;
        for (int i = 0; i < clicks; i++)
        {
            MouseDown(down);
            Thread.Sleep(hold);
            MouseUp(up);
            if (clicks > 1 && i < clicks - 1) Thread.Sleep(30);
        }
    }
    // 单次按下/释放：拖拽用，避免 MouseButton 成对 down+up 造成双击
    public static void MouseDown(uint flags)
    {
        var a = new INPUT[1];
        a[0].type = 0; a[0].mi.flags = flags;
        Send(a);
    }
    public static void MouseUp(uint flags)
    {
        var a = new INPUT[1];
        a[0].type = 0; a[0].mi.flags = flags;
        Send(a);
    }
    public static void MouseWheel(int amount)
    {
        var a = new INPUT[1];
        a[0].type = 0; a[0].mi.data = (uint)amount; a[0].mi.flags = 0x0800; // WHEEL
        Send(a);
    }
    public static void TypeText(string text)
    {
        var a = new INPUT[text.Length * 2];
        for (int i = 0; i < text.Length; i++)
        {
            a[i * 2].type = 1; a[i * 2].ki.scan = text[i]; a[i * 2].ki.flags = 0x0004; // UNICODE
            a[i * 2 + 1].type = 1; a[i * 2 + 1].ki.scan = text[i]; a[i * 2 + 1].ki.flags = 0x0004 | 0x0002; // UNICODE|KEYUP
        }
        Send(a);
    }
    public static void KeyDown(ushort vk)
    {
        var a = new INPUT[1];
        a[0].type = 1; a[0].ki.vk = vk;
        Send(a);
    }
    public static void KeyUp(ushort vk)
    {
        var a = new INPUT[1];
        a[0].type = 1; a[0].ki.vk = vk; a[0].ki.flags = 0x0002;
        Send(a);
    }
    // holdMs>0 时按住不放，用于长按（游戏移动、连续输入、长按菜单）
    public static void KeyPress(ushort vk, int holdMs = 0)
    {
        KeyDown(vk);
        if (holdMs > 0) Thread.Sleep(Math.Min(holdMs, 10000));
        else Thread.Sleep(12);
        KeyUp(vk);
    }

    [DllImport("user32.dll")] public static extern uint MapVirtualKey(uint code, uint mapType);

    // 需要 KEYEVENTF_EXTENDEDKEY 的键（否则会被当成小键盘/方向混淆）
    static bool IsExtKey(ushort vk) => vk == 0x21 || vk == 0x22 || vk == 0x23 || vk == 0x24 || vk == 0x25 || vk == 0x26
        || vk == 0x27 || vk == 0x28 || vk == 0x2D || vk == 0x2E || vk == 0x90 || vk == 0x91 || vk == 0x5B || vk == 0x5C || vk == 0x6F;

    /// <summary>
    /// 扫描码模式（KEYEVENTF_SCANCODE）。
    /// 为什么需要：一部分应用/游戏/远程终端只认硬件扫描码，不认虚拟键码（SendInput 的 vk 模式）。
    /// 扫描码 + 扩展键标志跟真键盘发出的东西几乎一样，兼容性明显好于 vk 模式。
    /// </summary>
    public static void KeyDownSc(ushort vk)
    {
        uint sc = MapVirtualKey(vk, 0);   // MAPVK_VK_TO_VSC
        // 扩展键扫描码要带 0xE0 前缀，KEYEVENTF_EXTENDEDKEY 就是在让系统补这个前缀
        var a = new INPUT[1];
        a[0].type = 1;
        a[0].ki.scan = (ushort)sc;
        a[0].ki.flags = 0x0008 | (IsExtKey(vk) ? 0x0001u : 0u);   // SCANCODE (| EXTENDEDKEY)
        Send(a);
    }

    public static void KeyUpSc(ushort vk)
    {
        uint sc = MapVirtualKey(vk, 0);
        var a = new INPUT[1];
        a[0].type = 1;
        a[0].ki.scan = (ushort)sc;
        a[0].ki.flags = 0x0008 | 0x0002 | (IsExtKey(vk) ? 0x0001u : 0u);   // SCANCODE | KEYUP (| EXTENDEDKEY)
        Send(a);
    }

    public static void KeyPressSc(ushort vk, int holdMs = 0)
    {
        KeyDownSc(vk);
        Thread.Sleep(holdMs > 0 ? Math.Min(holdMs, 10000) : 12);
        KeyUpSc(vk);
    }

    /// <summary>相对移动（Raw Input 应用要的形态）：不定位光标，只报位移增量。</summary>
    public static void MouseMoveRel(int dx, int dy)
    {
        var a = new INPUT[1];
        a[0].type = 0; a[0].mi.dx = dx; a[0].mi.dy = dy; a[0].mi.flags = 0x0001;   // MOUSEEVENTF_MOVE（无 ABSOLUTE）
        Send(a);
    }

    // ── 指针加速开关（HID 拖拽要 1:1 的相对位移，必须临时关掉"提高指针精确度"）──
    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool SystemParametersInfo(uint uiAction, uint uiParam, int[] pvParam, uint fWinIni);

    public static int[] GetMouseAccel()
    {
        var v = new int[3];
        try { SystemParametersInfo(0x0003 /*SPI_GETMOUSE*/, 0, v, 0); } catch { v[0] = 6; v[1] = 10; v[2] = 1; }
        return v;
    }

    public static void SetMouseAccel(int[] v)
    {
        if (v == null || v.Length < 3) return;
        SystemParametersInfo(0x0004 /*SPI_SETMOUSE*/, 0, v, 0x01 | 0x02 /*UPDATEINIFILE|SENDCHANGE*/);
    }

    [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(int x, int y);
    [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint flags);

    /// <summary>坐标 → 顶层窗口（穿透子控件）。用于回答"我到底点在了谁身上"。</summary>
    public static IntPtr WindowFromPointDeep(int x, int y)
    {
        try
        {
            var h = WindowFromPoint(x, y);
            if (h == IntPtr.Zero) return IntPtr.Zero;
            var root = GetAncestor(h, 2 /*GA_ROOT*/);
            return root != IntPtr.Zero ? root : h;
        }
        catch { return IntPtr.Zero; }
    }

    public static string ClassNameOf(IntPtr h)
    {
        try { var sb = new StringBuilder(256); GetClassName(h, sb, 256); return sb.ToString(); } catch { return ""; }
    }

    public static string ForegroundTitle()
    {
        try
        {
            IntPtr fg = GetForegroundWindow();
            if (fg != IntPtr.Zero)
            {
                var sb = new StringBuilder(256);
                GetWindowText(fg, sb, 256);
                string t = sb.ToString().Trim();
                if (t.Length > 0) return t.Length > 36 ? t.Substring(0, 36) + "…" : t;
            }
            var wins = ListWindows();
            if (wins.Count > 0 && wins[0].TryGetValue("title", out var tv))
            {
                string wt = Convert.ToString(tv).Trim();
                if (wt.Length > 0) return wt.Length > 36 ? wt.Substring(0, 36) + "…" : wt;
            }
            return "桌面";
        }
        catch { return "桌面"; }
    }

    public static List<Dictionary<string, object>> ListWindows()
    {
        var list = new List<Dictionary<string, object>>();
        IntPtr fg = GetForegroundWindow();
        EnumWindows((h, p) =>
        {
            if (!IsWindowVisible(h)) return true;
            int cloaked = 0;
            DwmGetWindowAttribute(h, 14, out cloaked, sizeof(int));
            if (cloaked != 0) return true;
            var sb = new StringBuilder(512); GetWindowText(h, sb, 512);
            string t = sb.ToString();
            if (t.Length == 0) return true;
            RECT r; if (!GetWindowRect(h, out r)) return true;
            // 最小化窗口的 GetWindowRect 是 (-32000,-32000,160,28)，高度 28 —— 被尺寸过滤掉后
            // 整台机器的窗口列表就"少了"它，调用方会误判成"窗口被关了"（2026-11-26 踩过）。
            // 所以最小化窗口一律保留，用 min 标记，让调用方自己决定要不要恢复。
            bool min = IsIconic(h);
            if (!min && (r.R - r.L < 80 || r.B - r.T < 60)) return true;
            var cb = new StringBuilder(256); GetClassName(h, cb, 256);
            uint pid; GetWindowThreadProcessId(h, out pid);
            list.Add(new Dictionary<string, object> {
                { "hwnd", (long)h.ToInt64() }, { "title", t }, { "cls", cb.ToString() },
                { "x", r.L }, { "y", r.T }, { "w", r.R - r.L }, { "h", r.B - r.T },
                { "pid", pid }, { "fg", h == fg }, { "min", min },
            });
            return true;
        }, IntPtr.Zero);
        return list;
    }

    public static ushort VkOf(string name)
    {
        string n = name.ToUpperInvariant();
        switch (n)
        {
            case "ENTER": return 0x0D; case "ESC": return 0x1B; case "TAB": return 0x09;
            case "BACKSPACE": return 0x08; case "DELETE": return 0x2E; case "INSERT": return 0x2D;
            case "UP": return 0x26; case "DOWN": return 0x28; case "LEFT": return 0x25; case "RIGHT": return 0x27;
            case "HOME": return 0x24; case "END": return 0x23; case "PAGEUP": return 0x21; case "PAGEDOWN": return 0x22;
            case "SPACE": return 0x20; case "ALT": return 0x12; case "CTRL": return 0x11; case "SHIFT": return 0x10;
            case "WIN": case "LWIN": return 0x5B; case "APPS": return 0x5D;
            case "CAPSLOCK": return 0x14; case "NUMLOCK": return 0x90; case "SCROLLLOCK": return 0x91;
            case "PRINTSCREEN": return 0x2C; case "PAUSE": return 0x13; case "NUMPAD0": return 0x60;
        }
        // F1-F12 → 0x70..0x7B
        if (n.Length >= 2 && n[0] == 'F' && int.TryParse(n.Substring(1), out int fn) && fn >= 1 && fn <= 12)
            return (ushort)(0x70 + fn - 1);
        // 单字符字母/数字 → 虚拟键码即 ASCII 大写
        if (n.Length == 1 && ((n[0] >= 'A' && n[0] <= 'Z') || (n[0] >= '0' && n[0] <= '9')))
            return (ushort)n[0];
        throw new Exception("unsupported key: " + name);
    }

    public static INPUT KeyInput(ushort vk, bool up)
    {
        var a = new INPUT(); a.type = 1; a.ki.vk = vk;
        if (up) a.ki.flags = 0x0002;
        return a;
    }

    // 组合键：先按下所有修饰键，再按主键，然后反向释放
    public static void Hotkey(string[] keys)
    {
        var mods = new List<ushort>(); ushort main = 0;
        foreach (var k in keys)
        {
            if (string.IsNullOrWhiteSpace(k)) continue;
            string n = k.Trim().ToUpperInvariant();
            if (n == "CTRL" || n == "SHIFT" || n == "ALT" || n == "WIN" || n == "LWIN") mods.Add(VkOf(n));
            else main = VkOf(n);
        }
        // 分段发送 + 帧间延迟：一次性同时间戳发送时，部分应用（如 Notepad）会忽略 Alt+F4 等组合键。
        if (mods.Count > 0)
        {
            Send(mods.Select(m => KeyInput(m, false)).ToArray());
            Thread.Sleep(28);
        }
        if (main != 0)
        {
            Send(new[] { KeyInput(main, false) });
            Thread.Sleep(38);
            Send(new[] { KeyInput(main, true) });
            Thread.Sleep(22);
        }
        for (int i = mods.Count - 1; i >= 0; i--)
        {
            Send(new[] { KeyInput(mods[i], true) });
            Thread.Sleep(12);
        }
    }

    // 激活窗口（按 hwnd；含还原最小化、AttachThreadInput 绕过前台锁）
    public static bool FocusWindow(long hwnd)
    {
        var h = new IntPtr(hwnd);
        if (h == IntPtr.Zero) return false;
        if (IsIconic(h)) ShowWindow(h, 9);
        uint fgPid; IntPtr fg = GetForegroundWindow();
        uint fgTid = GetWindowThreadProcessId(fg, out fgPid);
        uint curTid = GetCurrentThreadId();
        bool attached = false;
        if (fgTid != 0 && fgTid != curTid) attached = AttachThreadInput(curTid, fgTid, true);
        bool ok = SetForegroundWindow(h);
        if (!ok)
        {
            // 标准解锁技巧：模拟一次 Alt 空按后重试（前台锁允许）
            try { keybd_event(0x12, 0, 0, UIntPtr.Zero); keybd_event(0x12, 0, 0x0002, UIntPtr.Zero); } catch { }
            ok = SetForegroundWindow(h);
        }
        if (attached) AttachThreadInput(curTid, fgTid, false);
        if (!ok) { BringWindowToTop(h); ok = SetForegroundWindow(h); }
        if (!ok) { try { SwitchToThisWindow(h, false); } catch { } }
        return ok;
    }

    /// <summary>窗口客户区在屏幕上的矩形（去掉标题栏与边框）。观察画面只该看内容区。</summary>
    public static (int x, int y, int w, int h)? ClientRect(IntPtr hwnd)
    {
        if (hwnd == IntPtr.Zero || !IsWindow(hwnd)) return null;
        RECT rc;
        if (!GetClientRect(hwnd, out rc)) return null;
        int w = rc.R - rc.L, hh = rc.B - rc.T;
        if (w <= 0 || hh <= 0) return null;
        var pt = new POINT { X = 0, Y = 0 };
        if (!ClientToScreen(hwnd, ref pt)) return null;
        return (pt.X, pt.Y, w, hh);
    }

    [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out RECT rc);
    [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h, ref POINT p);

    public static long FindWindowByTitle(string titlePart)
    {
        if (string.IsNullOrEmpty(titlePart)) return 0;
        long found = 0;
        EnumWindows((h, p) =>
        {
            if (!IsWindowVisible(h)) return true;
            var sb = new StringBuilder(512); GetWindowText(h, sb, 512);
            if (sb.ToString().IndexOf(titlePart, StringComparison.OrdinalIgnoreCase) >= 0) { found = h.ToInt64(); return false; }
            return true;
        }, IntPtr.Zero);
        return found;
    }

    // ===== 剪贴板（CF_UNICODETEXT） =====
    public static string ClipboardGet()
    {
        if (!OpenClipboard(IntPtr.Zero)) return null;
        try
        {
            IntPtr h = GetClipboardData(13);
            if (h == IntPtr.Zero) return null;
            IntPtr p = GlobalLock(h);
            if (p == IntPtr.Zero) return null;
            try { return Marshal.PtrToStringUni(p); } finally { GlobalUnlock(h); }
        }
        finally { CloseClipboard(); }
    }

    public static bool ClipboardSet(string text)
    {
        if (text == null) text = "";
        if (!OpenClipboard(IntPtr.Zero)) return false;
        try
        {
            EmptyClipboard();
            int bytes = (text.Length + 1) * 2;
            IntPtr h = GlobalAlloc(0x0042, (UIntPtr)bytes); // GMEM_MOVEABLE | GMEM_ZEROINIT
            if (h == IntPtr.Zero) return false;
            IntPtr p = GlobalLock(h);
            if (p == IntPtr.Zero) { GlobalFree(h); return false; }
            try
            {
                for (int i = 0; i < text.Length; i++) Marshal.WriteInt16(p, i * 2, (short)text[i]);
                Marshal.WriteInt16(p, text.Length * 2, 0);
            }
            finally { GlobalUnlock(h); }
            return SetClipboardData(13, h) != IntPtr.Zero;
        }
        finally { CloseClipboard(); }
    }
}

// ============ OCR（PaddleOCR PP-OCRv4 det+rec 委托） ============
// ============ 语音合成（Windows 自带 SAPI，System.Speech 包） ============
// 用途：浮窗 say 的同时把话说出来。异步朗读，不阻塞命令循环。
static class Tts
{
    static System.Speech.Synthesis.SpeechSynthesizer _synth;
    static readonly object _lock = new object();
    public static int Rate = 0;

    public static (bool ok, string err) Speak(string text, int rate = 0)
    {
        try
        {
            lock (_lock)
            {
                if (_synth == null)
                {
                    _synth = new System.Speech.Synthesis.SpeechSynthesizer();
                    _synth.SetOutputToDefaultAudioDevice();
                }
                _synth.Rate = Math.Clamp(rate != 0 ? rate : Rate, -10, 10);
                _synth.SpeakAsyncCancelAll();   // 新话打断旧话，不排队积压
                _synth.SpeakAsync(text);
            }
            return (true, null);
        }
        catch (Exception e) { return (false, e.GetType().Name + ": " + e.Message); }
    }

    public static List<object> Voices()
    {
        var list = new List<object>();
        try
        {
            var s = new System.Speech.Synthesis.SpeechSynthesizer();
            foreach (var v in s.GetInstalledVoices())
                list.Add(new { name = v.VoiceInfo.Name, culture = v.VoiceInfo.Culture?.Name, enabled = v.Enabled });
            s.Dispose();
        }
        catch { }
        return list;
    }
}

static class Ocr
{
    public static readonly string Lang = "zh-Hans-CN";
    public static int StripeCount(int h) => 1;   // 兼容旧接口；PaddleOCR 不再条带化

    public static Dictionary<string, object> Run(byte[] buf, int w, int h, double scale, int maxBoxes = 0)
        => PaddleOcr.Run(buf, w, h, scale, maxBoxes);
}

// ============ 图片文件 OCR（从文件夹数据图片提取文本数据） ============
static class ImageFile
{
    public static (byte[] buf, int w, int h) Load(string path)
    {
        if (!System.IO.File.Exists(path)) throw new Exception("file not found: " + path);
        using var bmp = new Bitmap(path);
        int w = bmp.Width, h = bmp.Height;
        var buf = new byte[w * h * 4];
        var data = bmp.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
        try
        {
            int stride = data.Stride;
            if (stride == w * 4) Marshal.Copy(data.Scan0, buf, 0, buf.Length);
            else
            {
                for (int y = 0; y < h; y++)
                    Marshal.Copy(IntPtr.Add(data.Scan0, y * stride), buf, y * w * 4, w * 4);
            }
        }
        finally { bmp.UnlockBits(data); }
        return (buf, w, h);
    }

    public static Dictionary<string, object> Ocr(string path, double scale, int maxBoxes = 0)
    {
        var (buf, w, h) = Load(path);
        // maxBoxes>0 时限制送 rec 的框数：det 限幅调回 736 后能检出几十条，
        // 不设上限最坏要几秒（每框 rec ~100ms）。
        var res = PaddleOcr.Run(buf, w, h, scale, maxBoxes);
        res["file"] = path;
        res["imageW"] = w;
        res["imageH"] = h;
        return res;
    }
}

// ============ UIA（FlaUI.UIA3，STA 线程） ============
static class Uia
{
    const int MAX_NODES = 800;
    const int MAX_DEPTH = 16;

    public static List<Dictionary<string, object>> Run(long hwnd)
    {
        List<Dictionary<string, object>> result = null;
        Exception err = null;
        var t = new Thread(() =>
        {
            try { result = RunCore(new IntPtr(hwnd)); }
            catch (Exception e) { err = e; }
        });
        t.SetApartmentState(ApartmentState.STA);
        t.Start();
        if (!t.Join(30000)) throw new Exception("UIA_TIMEOUT");
        if (err != null) throw err;
        return result;
    }

    /// <summary>
    /// 后台"点击"一个 UIA 元素：按名字（精确/包含）+ 角色定位，依次尝试
    /// SelectionItem.Select → Invoke.Invoke → Toggle.Toggle。
    /// 为什么用它：这是唯一**不移动鼠标、不抢焦点**的点击方式（Chromium 忽略
    /// PostMessage 鼠标消息，SendInput 又会动真实指针）。
    /// </summary>
    public static Dictionary<string, object> Invoke(IntPtr hwnd, string name, string role, int index, bool contains)
    {
        Dictionary<string, object> result = null;
        Exception err = null;
        var t = new Thread(() =>
        {
            try { result = InvokeCore(hwnd, name, role, index, contains); }
            catch (Exception e) { err = e; }
        });
        t.SetApartmentState(ApartmentState.STA);
        t.Start();
        if (!t.Join(25000)) throw new Exception("UIA_TIMEOUT");
        if (err != null) throw err;
        return result;
    }

    static Dictionary<string, object> InvokeCore(IntPtr hwnd, string name, string role, int index, bool contains)
    {
        using var auto = new FlaUI.UIA3.UIA3Automation();
        var root = hwnd != IntPtr.Zero ? auto.FromHandle(hwnd) : auto.FromHandle(Win.GetForegroundWindow());
        if (root == null) return new Dictionary<string, object> { { "ok", false }, { "error", "NO_ROOT" } };

        var hits = new List<FlaUI.Core.AutomationElements.AutomationElement>();
        var labels = new List<string>();
        // 必须用 ControlViewWalker 逐层走：Chromium 的 UIA 树是按需加载的，
        // FindAllDescendants() 在它上面经常返回空（实测 ELEMENT_NOT_FOUND）。
        var walker = auto.TreeWalkerFactory.GetControlViewWalker();
        int scanned = 0;
        void Dfs(FlaUI.Core.AutomationElements.AutomationElement el, int depth)
        {
            if (el == null || depth > 18 || scanned > 4000) return;
            scanned++;
            string n = "", ty = "";
            try
            {
                n = el.Properties.Name.ValueOrDefault?.ToString() ?? "";
                ty = el.Properties.ControlType.ValueOrDefault.ToString();
            }
            catch { }
            // nameOk 三档：
            //   ① 给了 name → 按精确/包含匹配
            //   ② name 为空但给了 role → **按类型收全部**（调用方用 index 选第几个）
            //      —— 这一步是必须的：Chromium 里 <input type=checkbox> 的 accessible name
            //      常常是空的（label 是兄弟节点的独立 Text），按 name 永远找不到。
            //   ③ name 与 role 都空 → 不收（避免把整棵树当候选）
            bool nameOk = !string.IsNullOrEmpty(name) && (contains
                ? n.Contains(name, StringComparison.OrdinalIgnoreCase)
                : string.Equals(n.Trim(), name.Trim(), StringComparison.OrdinalIgnoreCase));
            bool roleOnly = string.IsNullOrEmpty(name) && !string.IsNullOrEmpty(role);
            bool roleOk = string.IsNullOrEmpty(role) || string.Equals(ty, role, StringComparison.OrdinalIgnoreCase);
            if (roleOnly)
            {
                if (roleOk && !string.IsNullOrEmpty(ty))
                {
                    hits.Add(el);
                    if (labels.Count < 8) labels.Add(ty + "|" + (n.Length > 0 ? n : "<empty>"));
                }
            }
            else if (nameOk && roleOk)
            {
                hits.Add(el);
                if (labels.Count < 8) labels.Add(ty + "|" + (n.Length > 0 ? n : "<empty>"));
            }
            FlaUI.Core.AutomationElements.AutomationElement child = null;
            // 单个节点取子会抛（元素失效/权限），不能因此中断整棵树 —— 实测 scanned 卡在 59 就是这么来的
            try { child = walker.GetFirstChild(el); } catch { child = null; }
            while (child != null)
            {
                Dfs(child, depth + 1);
                try { child = walker.GetNextSibling(child); } catch { break; }
            }
        }
        Dfs(root, 0);
        if (hits.Count == 0)
            return new Dictionary<string, object> { { "ok", false }, { "error", "ELEMENT_NOT_FOUND" }, { "scanned", scanned }, { "candidates", labels } };

        var target = hits[Math.Max(0, Math.Min(index, hits.Count - 1))];
        string used = null;
        try { if (target.Patterns.SelectionItem.IsSupported) { target.Patterns.SelectionItem.Pattern.Select(); used = "SelectionItem"; } } catch { }
        if (used == null) { try { if (target.Patterns.Invoke.IsSupported) { target.Patterns.Invoke.Pattern.Invoke(); used = "Invoke"; } } catch { } }
        if (used == null) { try { if (target.Patterns.Toggle.IsSupported) { target.Patterns.Toggle.Pattern.Toggle(); used = "Toggle"; } } catch { } }
        if (used == null) { try { target.Focus(); used = "Focus"; } catch { } }

        string txt = "", ctype = "";
        object rect = null;
        try
        {
            txt = target.Properties.Name.ValueOrDefault?.ToString() ?? "";
            ctype = target.Properties.ControlType.ValueOrDefault.ToString();
            var r = target.Properties.BoundingRectangle.ValueOrDefault;
            rect = new Dictionary<string, object> { { "x", r.Left }, { "y", r.Top }, { "w", r.Width }, { "h", r.Height } };
        }
        catch { }
        return new Dictionary<string, object>
        {
            { "ok", used != null },
            { "used", used },
            { "text", txt },
            { "role", ctype },
            { "rect", rect },
            { "matched", hits.Count },
            { "candidates", labels },
        };
    }

    static List<Dictionary<string, object>> RunCore(IntPtr hwnd)
    {
        var items = new List<Dictionary<string, object>>();
        int visited = 0;
        var errors = new List<string>();
        using var auto = new FlaUI.UIA3.UIA3Automation();
        var root = hwnd != IntPtr.Zero
            ? auto.FromHandle(hwnd)
            : auto.FromHandle(Win.GetForegroundWindow());
        if (root == null) { items.Add(new Dictionary<string, object> { { "source", "uia" }, { "text", "NO_ROOT" }, { "role", "debug" }, { "rect", new Dictionary<string, object> { { "x", 0 }, { "y", 0 }, { "w", 0 }, { "h", 0 } } } }); return items; }
        var walker = auto.TreeWalkerFactory.GetControlViewWalker();

        void Dfs(FlaUI.Core.AutomationElements.AutomationElement el, int depth)
        {
            if (items.Count >= MAX_NODES || depth > MAX_DEPTH) return;
            visited++;
            string name = null, type = null;
            int x = 0, y = 0, w = 0, h = 0;
            bool offscreen = false;
            try
            {
                name = el.Properties.Name.ValueOrDefault?.ToString();
                type = el.Properties.ControlType.ValueOrDefault.ToString();
                if (string.IsNullOrEmpty(type)) type = "Unknown";
                var r = el.Properties.BoundingRectangle.ValueOrDefault;
                if (r.Width > 0 && r.Height > 0) { x = r.Left; y = r.Top; w = r.Width; h = r.Height; }
                offscreen = el.Properties.IsOffscreen.ValueOrDefault;
            }
            catch (Exception ex)
            {
                if (errors.Count < 3) errors.Add(ex.GetType().Name + ": " + ex.Message);
                return;
            }
            if (offscreen) return;

            bool interesting = !string.IsNullOrWhiteSpace(name)
                || type is "Button" or "Edit" or "Hyperlink" or "CheckBox" or "RadioButton"
                or "ComboBox" or "MenuItem" or "TabItem" or "ListItem" or "TreeItem";
            if (interesting && w > 0 && h > 0)
            {
                items.Add(new Dictionary<string, object> {
                    { "source", "uia" },
                    { "text", name ?? "" },
                    { "role", type },
                    { "rect", new Dictionary<string, object> { { "x", x }, { "y", y }, { "w", w }, { "h", h } } },
                    { "hwnd", hwnd.ToInt64() },
                });
            }
            var child = walker.GetFirstChild(el);
            while (child != null && items.Count < MAX_NODES)
            {
                Dfs(child, depth + 1);
                child = walker.GetNextSibling(child);
            }
        }

        Dfs(root, 0);
        items.Insert(0, new Dictionary<string, object> {
            { "source", "uia" }, { "text", "visited=" + visited + " errors=" + string.Join(" | ", errors) },
            { "role", "debug" }, { "rect", new Dictionary<string, object> { { "x", 0 }, { "y", 0 }, { "w", 0 }, { "h", 0 } } },
        });
        return items;
    }
}

// ============ 注意力可视化小窗（WinForms overlay，STA 线程） ============
// 双缓冲窗体：直接在 new Form 上设 DoubleBuffered 不行（protected），必须子类。
// 不开这个，每帧 Invalidate 都是「先擦背景再画」→ 肉眼可见闪屏。
sealed class OverlayForm : Form
{
    public OverlayForm()
    {
        SetStyle(ControlStyles.OptimizedDoubleBuffer
               | ControlStyles.AllPaintingInWmPaint
               | ControlStyles.UserPaint, true);
        DoubleBuffered = true;
        UpdateStyles();
    }
    // 彻底不擦背景（WM_ERASEBKGND），否则双缓冲也压不住边缘闪
    protected override void OnPaintBackground(PaintEventArgs e) { }
}

// ============ 消息窗：AI 说的话独立成一个窗口，不与图像窗重叠 ============
// 为什么要分开：气泡画在图像窗里会盖住正在看的内容（实测挡住视频下部）。
// 布局：默认贴在图像窗上方 8px；上方放不下就放下方；没有图像窗则浮在屏幕右下角。
static class SayWindow
{
    sealed class SayForm : Form
    {
        public string Body = "";
        public SayForm()
        {
            FormBorderStyle = FormBorderStyle.None;
            TopMost = true;
            ShowInTaskbar = false;
            StartPosition = FormStartPosition.Manual;
            BackColor = Color.FromArgb(12, 20, 44);
            SetStyle(ControlStyles.OptimizedDoubleBuffer | ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint, true);
            DoubleBuffered = true;
        }
        // 不擦背景：双缓冲 + 不擦 = 不闪（与图像窗同一套手法）
        protected override void OnPaintBackground(PaintEventArgs e) { }
        protected override void OnPaint(PaintEventArgs e)
        {
            var g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            var rc = new Rectangle(0, 0, Width - 1, Height - 1);
            using var path = Overlay.RoundRect(rc, 10);
            using (var bg = new SolidBrush(Color.FromArgb(235, 12, 20, 44)))
            using (var pen = new Pen(Color.FromArgb(210, 96, 196, 255), 1.5f))
            {
                g.FillPath(bg, path);
                g.DrawPath(pen, path);
            }
            // 左侧竖条：标记"这句话来自 AI"
            using (var bar2 = new SolidBrush(Color.FromArgb(220, 96, 196, 255)))
                g.FillRectangle(bar2, 3, 8, 3, Height - 16);
            var flags = TextFormatFlags.WordBreak | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPadding;
            TextRenderer.DrawText(g, Body, bodyFont, new Rectangle(16, 6, Width - 28, Height - 12), Color.FromArgb(236, 244, 255), flags);
        }
    }

    static SayForm form;
    static string text = "";
    static long until = 0;
    public static string LastError;   // 创建失败时留下来，供 say 命令回报
    static Rectangle lastTarget;
    public static Rectangle LastTarget => lastTarget;
    public static Rectangle? Bounds
    {
        get
        {
            var f = form;
            if (f == null || f.IsDisposed) return null;
            try { return f.Bounds; } catch { return null; }
        }
    }
    static readonly object gate = new object();
    static readonly Font bodyFont = new Font("Microsoft YaHei UI", 11f, FontStyle.Bold);
    public static bool IsOpen { get { try { return form != null && !form.IsDisposed && form.Visible; } catch { return false; } } }

    public static bool VisibleNow
    {
        get { var f = form; if (f == null || f.IsDisposed) return false; try { return f.Visible; } catch { return false; } }
    }

    static int MeasureH(string t, int w)
    {
        var flags = TextFormatFlags.WordBreak | TextFormatFlags.NoPadding;
        var sz = TextRenderer.MeasureText(t, bodyFont, new Size(Math.Max(60, w - 28), 600), flags);
        return Math.Clamp(sz.Height + 20, 44, 170);
    }

    /// <summary>算目标矩形：图像窗上方优先，其次下方，最后屏幕右下角。</summary>
    static Rectangle Target(string t, Rectangle? anchor)
    {
        int w, x, y, hh;
        if (anchor.HasValue)
        {
            var a = anchor.Value;
            w = Math.Max(200, a.Width);
            hh = MeasureH(t, w);
            x = a.X;
            y = a.Y - hh - 8;
            if (y < 0) y = a.Bottom + 8;                        // 上方放不下 → 下方
            var scr = Screen.FromRectangle(a).WorkingArea;
            if (y + hh > scr.Bottom) y = Math.Max(scr.Top, scr.Bottom - hh - 8);
            if (x + w > scr.Right) x = Math.Max(scr.Left, scr.Right - w);
        }
        else
        {
            var scr = Screen.PrimaryScreen.WorkingArea;
            w = 420;
            hh = MeasureH(t, w);
            x = scr.Right - w - 16;
            y = scr.Bottom - hh - 16;
        }
        return new Rectangle(x, y, w, hh);
    }

    public static void Show(string t, int ms)
    {
        lock (gate) { text = t ?? ""; until = Environment.TickCount64 + Math.Max(1200, ms); }
        if (t.Trim().Length == 0) { Close(); return; }
        var target = Target(text, Overlay.CurrentBounds());
        lastTarget = target;
        if (form == null || form.IsDisposed)
        {
            var sig = new System.Threading.Tasks.TaskCompletionSource<bool>();
            var th = new Thread(() =>
            {
                try
                {
                    form = new SayForm { Bounds = target, Body = text, Text = "SA 消息" };
                    // 拖动：消息窗也能挪走
                    Point off = Point.Empty; bool drag = false;
                    form.MouseDown += (s, e) => { if (e.Button == MouseButtons.Left) { drag = true; off = e.Location; } };
                    form.MouseMove += (s, e) => { if (drag) form.Location = new Point(form.Left + e.X - off.X, form.Top + e.Y - off.Y); };
                    form.MouseUp += (s, e) => { drag = false; Overlay.SyncSayWindow(); };
                    form.DoubleClick += (s, e) => { try { Close(); } catch { } };
                    var timer = new System.Windows.Forms.Timer { Interval = 120 };
                    timer.Tick += (s, e) =>
                    {
                        try
                        {
                            bool live;
                            lock (gate) live = Environment.TickCount64 < until;
                            if (!live && form != null) { Close(); }
                        }
                        catch { }
                    };
                    timer.Start();
                    form.FormClosed += (s, e) => { try { timer.Stop(); } catch { } };
                    // 关键：Bounds 在构造时设置会被 WinForms 忽略（句柄还没建）。
                    // 必须在 Shown 里再设一次，并显式 Show + 抬高 z-order。
                    form.Shown += (s, e) =>
                    {
                        try
                        {
                            form.Bounds = target;
                            form.TopMost = true;
                            form.Visible = true;
                            form.BringToFront();
                        }
                        catch (Exception ex2) { LastError = "shown: " + ex2.Message; }
                        sig.TrySetResult(true);
                    };
                    Application.Run(form);
                }
                catch (Exception ex) { LastError = ex.GetType().Name + ": " + ex.Message; sig.TrySetResult(false); }
                form = null;
            });
            th.SetApartmentState(ApartmentState.STA);
            th.IsBackground = true;
            th.Start();
            try { sig.Task.Wait(1500); } catch { }
        }
        else
        {
            try
            {
                form.Invoke(new Action(() =>
                {
                    try { form.Body = text; form.Bounds = target; form.Invalidate(); } catch { }
                }));
            }
            catch { }
        }
    }

    /// <summary>图像窗移动/缩放时跟随。</summary>
    public static void Follow(Rectangle? anchor)
    {
        var f = form;
        if (f == null || f.IsDisposed) return;
        string t; lock (gate) t = text;
        if (t.Length == 0) return;
        var target = Target(t, anchor);
        try { f.Invoke(new Action(() => { try { f.Bounds = target; f.Invalidate(); } catch { } })); } catch { }
    }

    public static void Close()
    {
        var f = form;
        form = null;
        if (f == null) return;
        try { f.Invoke(new Action(() => { try { f.Close(); } catch { } })); } catch { }
    }
}

static class Overlay
{
    public static Form form;
    public static Label bar;   // 保留字段兼容旧引用，信息条已改自绘（见 BarH + DrawBar）
    public const int BarH = 40;
    public static readonly object Sync = new object();
    public static bool hasRect;
    public static Rectangle attRect;
    public static bool hasGaze;
    public static Point gazePt;
    public static string note = "";
    // 讲解字幕：与画面同框（重构：原先走独立的 SayWindow，现并入图像窗底部）
    public static string subtitle = "";
    public static long subtitleAt = 0;
    static readonly Font subtitleFont = new Font("Microsoft YaHei UI", 11.5f, FontStyle.Bold);
    public static byte[] frame;      // 最新采集帧 BGRA（watch 线程写）
    public static volatile int frameStamp;   // 帧序号：只在真换帧时自增，供重绘判断
    static bool sayJustCleared;              // 气泡刚消失的那一帧也要重绘一次
    public static int fw, fh;
    public static double fps;        // 采集帧率
    public static int originX = 0, originY = 0;  // 虚拟屏幕原点（多显示器，帧左上角虚拟坐标）
    public static bool IsOpen { get { try { return form != null && !form.IsDisposed && form.Visible; } catch { return false; } } }

    // ==== 浮窗自己的画面源 ====
    // 以前浮窗只吃 Watch.Loop 写的帧：只要没开 watch，画面区就永远黑——
    // 而 narrate / 单独 overlay 恰恰是没开 watch 的常态，所以用户看到的就是"一直是黑屏"。
    // 现在浮窗自己按 5fps 抓一张缩略图顶上，任何模式打开都有画面；watch 在跑时让位给它的帧。
    static Thread feedThread;
    static void StartFeed()
    {
        if (feedThread != null) return;
        feedThread = new Thread(() =>
        {
            try
            {
                while (form != null)
                {
                    if (Watch.IsFeeding) { Thread.Sleep(200); continue; }
                    try
                    {
                        int sw = Gdi.ScreenW(), sh = Gdi.ScreenH();
                        double sc = Math.Min(1.0, 900.0 / Math.Max(1, sw));
                        var (buf, bw, bh) = Gdi.CaptureSmall(0, 0, sw, sh, sc);
                        // CaptureSmall 返回共享缓冲（下一帧会覆盖），UI 线程要慢慢画，必须 clone
                        var copy = (byte[])buf.Clone();
                        lock (Sync)
                        {
                            frame = copy; fw = bw; fh = bh;
                            originX = 0; originY = 0;
                            frameStamp = unchecked(frameStamp + 1);
                            fps = 5;
                        }
                    }
                    catch { }
                    Thread.Sleep(200);
                }
            }
            catch { }
            feedThread = null;
        });
        feedThread.IsBackground = true;
        feedThread.Start();
    }

    /// <summary>图像窗当前矩形（消息窗据此定位）；未打开返回 null。</summary>
    static Rectangle cachedBounds;
    static volatile bool hasCachedBounds;
    public static Rectangle? CurrentBounds()
    {
        // 跨线程读控件属性不可靠，用 UI 线程刷新的缓存
        if (hasCachedBounds) return cachedBounds;
        return null;
    }

    /// <summary>图像窗移动/缩放后，让消息窗跟着走。</summary>
    public static void SyncSayWindow()
    {
        try { SayWindow.Follow(CurrentBounds()); } catch { }
    }
    // ==== say 气泡：AI 的话直接显示在小窗上（同时可选朗读）====
    public static string sayText = "";
    public static long sayUntil = 0;
    public static void Say(string text, int ms = 5000)
    {
        // 文字走独立消息窗，图像窗只留画面
        SayWindow.Show(text, ms);
    }
    public static void ClearSay() { SayWindow.Close(); }
    static volatile System.Threading.Tasks.TaskCompletionSource<bool> ReadySignal = new System.Threading.Tasks.TaskCompletionSource<bool>();

    // 等待窗口真正显示出来（<3s 超时）；失败返回 false
    public static bool WaitReady(int ms)
    {
        try { return ReadySignal.Task.Wait(ms) && ReadySignal.Task.Result; } catch { return false; }
    }

    public static void Open(int x, int y, int w, int h)
    {
        if (form != null) return;
        ReadySignal = new System.Threading.Tasks.TaskCompletionSource<bool>();
        var shownSignal = new System.Threading.Tasks.TaskCompletionSource<bool>();
        var t = new Thread(() =>
        {
            try
            {
                form = new OverlayForm
                {
                    Text = "SA 注意力",
                    TopMost = true,
                    ShowInTaskbar = false,
                    FormBorderStyle = FormBorderStyle.None,
                    StartPosition = FormStartPosition.Manual,
                    Bounds = new Rectangle(x, y, w, h),
                    BackColor = Color.Black,
                };
                // 信息条改为自绘（PaintFrame → DrawBar），不再用 Label：Label 画不了圆点/分隔线/左右分层
                form.DoubleClick += (s, e) => { try { form.Close(); } catch { } };
                Point dragOff = Point.Empty; bool dragging = false;
                form.MouseDown += (s, e) => { if (e.Button == MouseButtons.Left) { dragging = true; dragOff = e.Location; } };
                form.MouseMove += (s, e) => { if (dragging) form.Location = new Point(form.Left + e.X - dragOff.X, form.Top + e.Y - dragOff.Y); };
                form.MouseUp += (s, e) => dragging = false;
                form.Paint += (s, e) => PaintFrame(e.Graphics, form.ClientSize);
                // 重绘定时器：100ms 只做事，不样样都干
                // 三条节流（每条都曾是闪屏源）：
                //   ① 标题只在 note 真变时改 —— 每 tick 改 Text 会发 WM_SETTEXT 触发重排
                //   ② SetWindowPos 每 tick 调 = 每 100ms 强制重排 z 序 → 闪；降到 1s
                //   ③ 帧没变就不 Invalidate
                var timer = new System.Windows.Forms.Timer { Interval = 100 };
                string lastTitle = "";
                int lastFrameStamp = -1, tickCount = 0;
                timer.Tick += (s, e) =>
                {
                    try
                    {
                        tickCount++;
                        string want = note.Length > 0 ? "SA 注意力 - " + note : "SA 注意力";
                        if (want != lastTitle) { lock (Sync) { form.Text = want; } lastTitle = want; }
                        if (tickCount % 10 == 0) Win.RaiseTopmost(form.Handle);   // 1s 一次足够
                        int stamp = frameStamp;
                        bool sayLive = sayText.Length > 0 && Environment.TickCount64 < sayUntil;
                        if (stamp != lastFrameStamp || sayLive || sayJustCleared)
                        {
                            lastFrameStamp = stamp;
                            sayJustCleared = sayLive;   // 记录"上一帧还在显示气泡"
                            form.Invalidate();
                        }
                    }
                    catch { }
                };
                timer.Start();
                form.FormClosed += (s, e) => { try { timer.Stop(); } catch { } };
                form.Shown += (s, e) =>
                {
                    try
                    {
                        Win.RaiseTopmost(form.Handle);
                        // 浮窗不进截图：否则画面区照镜子，VLM 还会读到自己的字幕
                        Win.SetCaptureExcluded(form.Handle);
                        bool ok = form != null && form.IsHandleCreated && !form.IsDisposed;
                        shownSignal.TrySetResult(ok);
                    }
                    catch { shownSignal.TrySetResult(false); }
                };
                StartFeed();
                Application.Run(form);
            }
            catch { shownSignal.TrySetResult(false); }
            form = null; bar = null;
        });
        t.SetApartmentState(ApartmentState.STA);
        t.IsBackground = true;
        t.Start();
        // 等待窗口显示信号（最多 3 秒），把结果记入 ReadySignal
        try
        {
            bool ok = shownSignal.Task.Wait(3000);
            ReadySignal.TrySetResult(ok && shownSignal.Task.Result);
        }
        catch { ReadySignal.TrySetResult(false); }
        // 小窗画面由 watch 引擎供帧（单一采集引擎，插件编排保证 watch 已启动）
    }

    public static void Close()
    {
        try { SayWindow.Close(); } catch { }
        var f = form;
        if (f == null) return;
        try { f.Invoke(new Action(() => { try { f.Close(); } catch { } })); } catch { }
        form = null; bar = null;
    }

    /// <summary>运行时改小窗尺寸（手机竖屏画面用竖窗，画面才不被压成细条）。</summary>
    public static bool Resize(int w, int h, int aspect = 0)
    {
        var f = form;
        if (f == null) return false;
        try
        {
            f.Invoke(new Action(() =>
            {
                try
                {
                    var b = f.Bounds;
                    // 保持左上角不动；贴住屏幕右/下边时改为反向扩展，避免跑出屏幕
                    int x = b.X, y = b.Y;
                    var scr = Screen.FromControl(f).WorkingArea;
                    if (x + w > scr.Right) x = Math.Max(scr.Left, scr.Right - w);
                    if (y + h > scr.Bottom) y = Math.Max(scr.Top, scr.Bottom - h);
                    f.Bounds = new Rectangle(x, y, w, h);
                }
                catch { }
            }));
            SyncSayWindow();
            return true;
        }
        catch { return false; }
    }

    // UI 线程：绘制最新帧 + 注意力标注 + say 气泡 + 底部信息条（全部自绘）
    // 设计语言：深蓝底 (10,16,34) / 强调青蓝 (96,196,255) / 主文字 (232,240,255) / 次要 (150,175,205)
    static void PaintFrame(Graphics g, Size client)
    {
        lock (Sync)
        {
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            int vw = client.Width;
            // 上下分区：先留出字幕区高度，画面只占剩下的部分（不是叠加，是让位）
            int subH = 0;
            if (!string.IsNullOrEmpty(subtitle))
            {
                var mflags = TextFormatFlags.WordBreak | TextFormatFlags.NoPadding;
                int mw = Math.Max(40, vw - 24);
                var msz = TextRenderer.MeasureText(subtitle, subtitleFont, new Size(mw, 400), mflags);
                subH = Math.Min((int)(client.Height * 0.55), Math.Max(40, msz.Height + 16));
            }
            int vh = Math.Max(1, client.Height - BarH - subH);   // 画面可用高度

            if (frame != null && fw > 0 && fh > 0)
            {
                var bmp = BgraToBitmap(frame, fw, fh);   // 复用缓冲，不能 using（Dispose 会毁掉缓存）
                double scale = Math.Min((double)vw / fw, (double)vh / fh);
                int dw = (int)(fw * scale), dh = (int)(fh * scale);
                int dx = (vw - dw) / 2, dy = (vh - dh) / 2;
                g.DrawImage(bmp, dx, dy, dw, dh);

                // 注意力区域：四角括号（画满框会遮挡内容，括号只标边界）
                if (hasRect)
                {
                    int rx = dx + (int)((attRect.X - originX) * scale), ry = dy + (int)((attRect.Y - originY) * scale);
                    int rw = Math.Max(6, (int)(attRect.Width * scale)), rh = Math.Max(6, (int)(attRect.Height * scale));
                    using var pen = new Pen(Color.FromArgb(235, 255, 86, 96), 2f);
                    DrawCorners(g, pen, new Rectangle(rx, ry, rw, rh));
                }
                // 注视点：同心圆 + 十字
                if (hasGaze)
                {
                    int gx = dx + (int)((gazePt.X - originX) * scale), gy = dy + (int)((gazePt.Y - originY) * scale);
                    using var pen = new Pen(Color.FromArgb(235, 120, 240, 140), 1.6f);
                    g.DrawEllipse(pen, gx - 7, gy - 7, 14, 14);
                    g.DrawEllipse(pen, gx - 2, gy - 2, 4, 4);
                    g.DrawLine(pen, gx - 12, gy, gx - 9, gy);
                    g.DrawLine(pen, gx + 9, gy, gx + 12, gy);
                    g.DrawLine(pen, gx, gy - 12, gx, gy - 9);
                    g.DrawLine(pen, gx, gy + 9, gx, gy + 12);
                }
                // 气泡不再画在图像窗里 —— 文字走独立的消息窗（SayWindow），避免遮挡画面
            }
            // 讲解字幕层：叠在画面底部，半透明底 + 左侧高亮条，多行自适应
            if (!string.IsNullOrEmpty(subtitle))
            {
                var flags = TextFormatFlags.WordBreak | TextFormatFlags.NoPadding;
                int pad = 12, maxW = Math.Max(40, vw - pad * 2);
                var sz = TextRenderer.MeasureText(subtitle, subtitleFont, new Size(maxW, 300), flags);
                // 上限放到画面区 72%：字幕优先完整显示，宁可压小画面也不截断文字
                int sh = subH > 0 ? subH : Math.Max(40, sz.Height + 16);
                int sy = vh;   // 紧接画面下沿，独立区域
                using (var bg = new SolidBrush(Color.FromArgb(212, 8, 12, 26)))
                    g.FillRectangle(bg, 0, sy, vw, sh);
                using (var bar = new SolidBrush(Color.FromArgb(235, 96, 196, 255)))
                    g.FillRectangle(bar, 0, sy, 3, sh);
                TextRenderer.DrawText(g, subtitle, subtitleFont,
                    new Rectangle(pad, sy + 9, maxW, sh - 18), Color.FromArgb(242, 247, 255), flags);
            }
            DrawBar(g, client.Width, vh + subH);   // 状态条在字幕区之下
            try { cachedBounds = new Rectangle(form != null ? form.Left : 0, form != null ? form.Top : 0, client.Width, client.Height); hasCachedBounds = true; } catch { }
        }
    }

    /// <summary>四角括号（长度按框大小自适应，最长 18px）。</summary>
    static void DrawCorners(Graphics g, Pen pen, Rectangle r)
    {
        int len = Math.Max(6, Math.Min(18, Math.Min(r.Width, r.Height) / 4));
        // 左上
        g.DrawLine(pen, r.Left, r.Top, r.Left + len, r.Top);
        g.DrawLine(pen, r.Left, r.Top, r.Left, r.Top + len);
        // 右上
        g.DrawLine(pen, r.Right, r.Top, r.Right - len, r.Top);
        g.DrawLine(pen, r.Right, r.Top, r.Right, r.Top + len);
        // 左下
        g.DrawLine(pen, r.Left, r.Bottom, r.Left + len, r.Bottom);
        g.DrawLine(pen, r.Left, r.Bottom, r.Left, r.Bottom - len);
        // 右下
        g.DrawLine(pen, r.Right, r.Bottom, r.Right - len, r.Bottom);
        g.DrawLine(pen, r.Right, r.Bottom, r.Right, r.Bottom - len);
    }

    public static GraphicsPath RoundRect(Rectangle r, int rad)
    {
        var p = new GraphicsPath();
        int d = Math.Max(2, rad * 2);
        if (d > r.Width) d = r.Width;
        if (d > r.Height) d = r.Height;
        p.AddArc(r.X, r.Y, d, d, 180, 90);
        p.AddArc(r.Right - d, r.Y, d, d, 270, 90);
        p.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
        p.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
        p.CloseFigure();
        return p;
    }

    static readonly Font noteFont = new Font("Microsoft YaHei UI", 9.5f);
    static readonly Font metaFont = new Font("Microsoft YaHei UI", 9f);
    static readonly Font sayFont = new Font("Microsoft YaHei UI", 10f, FontStyle.Bold);

    /// <summary>底部信息条：左=状态圆点+注意点，右=区域尺寸+帧率（单行省略，互不挤压）。</summary>
    static void DrawBar(Graphics g, int w, int y)
    {
        int pad = 10, dot = 7, gap = 8;
        using (var bg = new SolidBrush(Color.FromArgb(240, 10, 16, 34)))
            g.FillRectangle(bg, 0, y, w, BarH);
        using (var line = new Pen(Color.FromArgb(80, 96, 196, 255), 1f))
            g.DrawLine(line, 0, y, w, y);

        // 状态圆点：绿=在动，琥珀=静止
        bool live = fps > 0.5;
        using (var b = new SolidBrush(live ? Color.FromArgb(95, 220, 130) : Color.FromArgb(225, 190, 95)))
            g.FillEllipse(b, pad, y + (BarH - dot) / 2, dot, dot);

        // 右侧指标（先量，右边优先占位）
        string right = (hasRect ? attRect.Width + "×" + attRect.Height + "   " : "") + fps.ToString("0.0") + " fps";
        var rf = TextFormatFlags.NoPadding | TextFormatFlags.SingleLine | TextFormatFlags.VerticalCenter | TextFormatFlags.Right;
        int rightW = TextRenderer.MeasureText(right, metaFont, new Size(w, BarH), rf).Width + 2;
        int leftX = pad + dot + gap;
        int leftMax = Math.Max(30, w - leftX - rightW - pad - gap);
        var lf = TextFormatFlags.NoPadding | TextFormatFlags.SingleLine | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis;
        TextRenderer.DrawText(g, note.Length > 0 ? note : "空闲", noteFont,
            new Rectangle(leftX, y, leftMax, BarH), Color.FromArgb(232, 240, 255), lf);
        TextRenderer.DrawText(g, right, metaFont,
            new Rectangle(w - pad - rightW, y, rightW, BarH), Color.FromArgb(150, 175, 205), rf);
    }

    // 复用同一张位图：480×270@100ms 原来每秒 new 10 张 Bitmap，GC 压力直接表现为卡顿
    static Bitmap _frameBmp;
    static int _frameBmpW, _frameBmpH;
    static Bitmap BgraToBitmap(byte[] bgra, int w, int h)
    {
        if (_frameBmp == null || _frameBmpW != w || _frameBmpH != h)
        {
            try { _frameBmp?.Dispose(); } catch { }
            // 必须用 32bppRgb：GDI 的 GetDIBits(32bpp BI_RGB) 不填 alpha，第 4 字节恒为 0，
            // 按 ARGB 画出来是全透明 → 露出窗体黑底，浮窗"一直是黑屏"就是这个原因。
            _frameBmp = new Bitmap(w, h, PixelFormat.Format32bppRgb);
            _frameBmpW = w; _frameBmpH = h;
        }
        var data = _frameBmp.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.WriteOnly, PixelFormat.Format32bppRgb);
        Marshal.Copy(bgra, 0, data.Scan0, bgra.Length);
        _frameBmp.UnlockBits(data);
        return _frameBmp;
    }
}

// ============ 持续采集线程（AI 控频 + 变化检测 + 自动调速） ============
// ============ 单一采集流（FrameHub）：Watch/Interpret 共享一次采集 ============
static class FrameHub
{
    static Thread thread;
    static volatile bool running;
    static volatile int intervalMs = 100;
    // ==== 连续帧指标（60fps × 60s = 3600 帧，要求零空洞）====
    public static long Gaps;              // 超过 1.5×间隔的空洞次数
    public static long MaxGapMs;          // 最长空洞
    public static long StartTicks;
    public static int TargetFps = 100;
    static byte[] hubBufA, hubBufB;
    static bool hubFlip;
    static StreamWriter frameLog;
    static readonly object LogLock = new object();
    static long lastTs;
    static int motionCells;

    public static void OpenFrameLog(string path)
    {
        lock (LogLock)
        {
            try { frameLog?.Flush(); frameLog?.Dispose(); } catch { }
            frameLog = null;
            try
            {
                Directory.CreateDirectory(Path.GetDirectoryName(path));
                frameLog = new StreamWriter(new FileStream(path, FileMode.Create, FileAccess.Write, FileShare.Read, 1 << 16), new System.Text.UTF8Encoding(false));
                frameLog.AutoFlush = false;
            }
            catch { frameLog = null; }
        }
    }

    public static void CloseFrameLog()
    {
        lock (LogLock)
        {
            try { frameLog?.Flush(); frameLog?.Dispose(); } catch { }
            frameLog = null;
        }
    }
    public const int ActiveMs = 16;   // 画面一动立刻拉满 60fps（16.6ms/帧）
    public const int IdleMs = 220;

    // 采集间隔自适应：静止时降低全屏 GDI 抓取频率（省 CPU），
    // 但 watch / 注意力小窗需要流畅画面时保持活跃频率。
    static long lastMotionAt;
    public const int SettleMs = 1200;   // 动作结束后保持 60fps 的粘滞时间，避免抖动来回切档

    public static void SetLoad(bool idle)
    {
        try
        {
            long now = Environment.TickCount64;
            if (!idle) lastMotionAt = now;
            if (Watch.IsWatching || Overlay.IsOpen) { intervalMs = ActiveMs; return; }
            // 一旦有动作，立即拉满 60fps；静止后要静置 SettleMs 才降档（滞回）
            intervalMs = (now - lastMotionAt) < SettleMs ? ActiveMs : IdleMs;
        }
        catch { intervalMs = ActiveMs; }
    }
    static readonly object L = new object();
    static byte[] buf; static int bw, bh;
    static long seq, tsTicks;
    static long frames, totalCaptureMs;
    static int lastCaptureMs;
    static double fps;
    static int refs;

    public static bool Running => running;
    public static int Width { get { lock (L) return bw; } }
    public static int Height { get { lock (L) return bh; } }
    public static long Seq { get { lock (L) return seq; } }
    public static int LastCaptureMs { get { lock (L) return lastCaptureMs; } }
    public static double Fps { get { lock (L) return fps; } }
    public static long Frames { get { lock (L) return frames; } }
    public static double AvgCaptureMs { get { lock (L) return frames > 0 ? (double)totalCaptureMs / frames : 0; } }

    // 引用计数：无人订阅时停止采集，避免空转
    public static void SetInterval(int ms) { intervalMs = Math.Max(4, Math.Min(2000, ms)); }

    public static void Acquire()
    {
        lock (L)
        {
            refs++;
            // 不能绑 refs==1：frames_stop 之后 refs 若不为 0，Acquire 永远重启不了采集线程，
            // 表现为「采集永久死亡 + 消费方 100% CPU 空转」。
            if (!running)
            {
                running = true;
                gen++;                 // 换代：上一代线程在下一轮循环自己退出
                int myGen = gen;
                thread = new Thread(() => Loop(myGen)) { IsBackground = true };
                thread.Start();
            }
        }
    }
    public static void Release()
    {
        lock (L)
        {
            refs = Math.Max(0, refs - 1);
            if (refs == 0) running = false;
        }
    }

    // 等待比 lastSeen 更新的帧；超时返回 null
    public static byte[] WaitNext(long lastSeen, int timeoutMs, out int w, out int h, out long s, out long ts)
    {
        lock (L)
        {
            if (!running)
            {
                // 未运行时若立刻返回 null，Watch/Interpret/Infer 会无 sleep 死循环烧核
                System.Threading.Monitor.Wait(L, Math.Min(50, Math.Max(1, timeoutMs)));
                w = bw; h = bh; s = seq; ts = tsTicks;
                return null;
            }
            long deadline = Environment.TickCount64 + Math.Max(1, timeoutMs);
            while (running && seq == lastSeen)
            {
                long remain = deadline - Environment.TickCount64;
                if (remain <= 0) break;
                System.Threading.Monitor.Wait(L, (int)Math.Min(remain, 100));
            }
            w = bw; h = bh; s = seq; ts = tsTicks;
            return seq == lastSeen ? null : buf;
        }
    }

    public static void ResetStats()
    {
        lock (L) { frames = 0; totalCaptureMs = 0; Gaps = 0; MaxGapMs = 0; fpsFrames0 = frames; }
        StartTicks = Environment.TickCount64;
        lastTs = 0;
    }
    static long fpsFrames0;

    public static object Stats()
    {
        lock (L)
        {
            long el = Math.Max(1, Environment.TickCount64 - StartTicks);
            return new
            {
                running,
                targetFps = TargetFps,
                intervalMs,
                frames,
                seq,
                fps = Math.Round(frames * 1000.0 / el, 2),
                elapsedMs = Environment.TickCount64 - StartTicks,
                lastCaptureMs,
                avgCaptureMs = frames > 0 ? Math.Round((double)totalCaptureMs / frames, 2) : 0,
                gaps = Gaps,
                maxGapMs = MaxGapMs,
                dropped = Gaps,
                expectedFrames = (long)Math.Round(el * TargetFps / 1000.0),
                loops = loops,          // 采集循环数：>1 说明旧线程没退出（世代号失效）
            };
        }
    }

    public static void Stop()
    {
        // 强制停：引用计数一并清零，否则下次 Acquire 只把 refs 加到 2，
        // 「refs==1 && !running」永不成立 → 采集线程再也起不来。
        lock (L) { running = false; refs = 0; gen++; System.Threading.Monitor.PulseAll(L); }
    }

    // 世代号：stop→立刻 start 时，旧线程可能还在 WaitNext/拷贝里没退出。
    // 只靠 volatile bool 会让两条采集线程并存（重复帧、重复 change 事件、双倍 CPU）。
    static int gen;
    // 同时在跑的采集循环数：世代号修复后恒为 1。用吞吐推断双线程不可靠（Capture 有锁会互相串行化），
    // 所以直接把这个数暴露出去，成为可断言的证据。
    static int loops;

    static void Loop(int myGen)
    {
        int sw = Gdi.ScreenW(), sh = Gdi.ScreenH();
        long fpsTs = Environment.TickCount64, fpsFrames = 0;
        System.Threading.Interlocked.Increment(ref loops);
        try
        {
        while (running && myGen == gen)
        {
            var t0 = Stopwatch.StartNew();
            long dt = 0; int ms = 0;
            try
            {
                // 高速档（60fps 目标）用半分辨率采集：数据量 1/4，跳过全屏回读瓶颈；
                // 识别帧需要全分辨率时由 Infer 自己补抓。
                var (b, w, h) = intervalMs <= 20
                    ? Gdi.CaptureSmallParallel(sw, sh, 0.4)
                    : Gdi.Capture(0, 0, sw, sh);
                // 双缓冲：Capture 复用内部数组，这里拷贝到轮换缓冲，避免消费者读到撕裂帧且不产生分配
                int needBytes = b.Length;
                if (hubBufA == null || hubBufA.Length != needBytes) { hubBufA = new byte[needBytes]; hubBufB = new byte[needBytes]; }
                var dstBuf = hubFlip ? hubBufA : hubBufB;
                hubFlip = !hubFlip;
                Buffer.BlockCopy(b, 0, dstBuf, 0, needBytes);
                b = dstBuf;
                ms = (int)t0.ElapsedMilliseconds;
                long nowTicks = Environment.TickCount64;
                dt = lastTs == 0 ? 0 : nowTicks - lastTs;
                lastTs = nowTicks;
                // 空洞判定：两帧间隔超过 1.5 倍目标间隔即视为丢帧
                if (dt > 0 && TargetFps > 0)
                {
                    long limit = (long)(1500.0 / TargetFps);
                    if (dt > limit) { Gaps++; if (dt > MaxGapMs) MaxGapMs = dt; }
                }
                lock (L)
                {
                    buf = b; bw = w; bh = h; seq++; tsTicks = DateTime.UtcNow.Ticks;
                    frames++; totalCaptureMs += ms; lastCaptureMs = ms;
                    System.Threading.Monitor.PulseAll(L);
                    long now = Environment.TickCount64;
                    if (now - fpsTs >= 1000)
                    {
                        fps = (frames - fpsFrames) * 1000.0 / Math.Max(1, now - fpsTs);
                        fpsTs = now; fpsFrames = frames;
                    }
                }
            }
            catch { }
            lock (LogLock)
            {
                if (frameLog != null)
                {
                    try
                    {
                        frameLog.Write("{\"s\":");
                        frameLog.Write(seq);
                        frameLog.Write(",\"t\":");
                        frameLog.Write(Environment.TickCount64 - StartTicks);
                        frameLog.Write(",\"dt\":");
                        frameLog.Write(dt);
                        frameLog.Write(",\"cap\":");
                        frameLog.Write(ms);
                        frameLog.Write("}\n");
                        if (seq % 60 == 0) frameLog.Flush();
                    }
                    catch { }
                }
            }
            int sleep = intervalMs - (int)t0.ElapsedMilliseconds;
            if (sleep > 0) Thread.Sleep(sleep);
            else if (sleep < -2) { /* 落后于目标帧率：记一次欠帧 */ }
        }
        }
        finally { System.Threading.Interlocked.Decrement(ref loops); }
    }
}

static class Watch
{
    static Thread thread;
    static volatile bool watching;
    /// <summary>采集线程是否在跑（浮窗据此决定要不要自己喂帧）。</summary>
    public static bool IsFeeding => watching;
    static volatile int curMs = 0;        // 当前实际采样间隔（自适应浮动，不是固定值）
    static volatile int loopFrames = 0;    // 循环帧计数（诊断：确认 Watch.Loop 真的在跑）
    static volatile int changeEmits = 0;   // change 事件发出次数
    static readonly object SyncLock = new object();
    public static bool IsWatching => watching;
    public static int EffectiveMs => curMs > 0 ? curMs : IntervalMs;
    public static int IntervalMs = 1000;
    static readonly int FastMs = 100;
    static volatile bool motion;
    static double motionRatio;
    static Rectangle motionRect;
    static long motionSince;
    static bool everDetected;
    static long lastChangeEventAt;
    public static string LastChangeError;   // 发事件失败留痕
    public static int LoopFrames => loopFrames;
    public static int ChangeEmits => changeEmits;
    static Rectangle focusRect = Rectangle.Empty;   // 焦点区域（空=全屏）。用于"感知对话输出"式定向观察
    static string lastOcrText = "";                 // 上次 OCR 摘要（增量 diff 基准）
    static readonly int[] LastSamples = new int[(3840 / 16 + 1) * (2160 / 16 + 1)];
    static readonly bool[] SampleValid = new bool[(3840 / 16 + 1) * (2160 / 16 + 1)];

    public static bool Motion => motion;
    public static double MotionRatio => motionRatio;
    public static Rectangle MotionRect => motionRect;

    public static void Start(int intervalMs)
    {
        IntervalMs = Math.Max(10, intervalMs);
        curMs = IntervalMs;               // 从基准起步，之后自己浮动
        if (watching) return;
        watching = true;
        gen++;
        int myGen = gen;
        FrameHub.Acquire();
        thread = new Thread(() => Loop(myGen)) { IsBackground = true };
        thread.Start();
    }

    public static void Stop() { watching = false; gen++; FrameHub.Release(); }

    // 稀疏网格采样（步长 32px）：当前帧与上一帧逐格比较，统计变化率与包围盒
    static readonly int[] RecentChanges = new int[6];  // 近 6 帧变化点数（滑动窗口）
    static int windowSum;
    static int frameIdx;

    // 返回本帧变化点数；运动判定在 Loop 里用窗口累计 + 单帧比例
    static int DetectMotion(byte[] buf, int w, int h)
    {
        const int step = 16;             // 屏幕坐标下的格宽（固定，不随帧缩放变）
        const int chTh = 20;             // 通道差阈值
        const double ratioTh = 0.0008;   // 变化格比例阈值（0.08%）
        // 格网固定建在「屏幕坐标」上：快档帧是 0.4× 缩小图，若按帧坐标建格，
        // 切档时格点位置整体错位（LastSamples 的索引含义变了）→ 凭空报一次大面积运动。
        if (w <= 0 || h <= 0) return 0;
        int scrW = Gdi.ScreenW(), scrH = Gdi.ScreenH();
        double kx = (double)w / scrW, ky = (double)h / scrH;   // 帧像素 / 屏幕像素
        int cols = scrW / step + 1, rows = scrH / step + 1;
        int changes = 0, total = 0;
        int minX = int.MaxValue, minY = int.MaxValue, maxX = -1, maxY = -1;
        for (int gy = 0; gy < rows; gy++)
        {
            int sy = gy * step;
            int fy = (int)Math.Round((sy + step / 2.0) * ky);
            if (fy >= h) fy = h - 1;
            if (fy < 0) fy = 0;
            for (int gx = 0; gx < cols; gx++)
            {
                int sx = gx * step;
                int fx = (int)Math.Round((sx + step / 2.0) * kx);
                if (fx >= w) fx = w - 1;
                if (fx < 0) fx = 0;
                int idx = gy * cols + gx;
                if (idx >= LastSamples.Length) continue;
                int off = (fy * w + fx) * 4;
                int b = buf[off], g = buf[off + 1], r = buf[off + 2];
                int cur = (r << 16) | (g << 8) | b;
                if (SampleValid[idx])
                {
                    int pr = (LastSamples[idx] >> 16) & 0xFF, pg = (LastSamples[idx] >> 8) & 0xFF, pb = LastSamples[idx] & 0xFF;
                    if (Math.Abs(r - pr) > chTh || Math.Abs(g - pg) > chTh || Math.Abs(b - pb) > chTh)
                    {
                        changes++;
                        if (sx < minX) minX = sx; if (sy < minY) minY = sy;
                        if (sx > maxX) maxX = sx; if (sy > maxY) maxY = sy;
                    }
                }
                LastSamples[idx] = cur;
                SampleValid[idx] = true;
                total++;
            }
        }
        double ratio = total > 0 ? (double)changes / total : 0;
        lock (SyncLock)
        {
            motionRatio = ratio;
            // 滑动窗口：近 6 帧累计变化点数（细粒度运动：滚动文字/动画小变化也能感知）
            windowSum -= RecentChanges[frameIdx];
            RecentChanges[frameIdx] = changes;
            windowSum += changes;
            frameIdx = (frameIdx + 1) % RecentChanges.Length;
            bool m = ratio > ratioTh || windowSum >= 12;
            if (m)
            {
                // 运动可能由滑动窗口（windowSum ≥ 12）触发，而本帧一个格子都没变 ——
                // 这时 min/max 还是哨兵值 int.MaxValue，直接建矩形会得到
                // {{x:2147483647, w:1, h:1}} 这种垃圾框（overlay 红框/观察汇报都会显示它）。
                if (changes > 0 && minX != int.MaxValue && maxX >= minX)
                    motionRect = new Rectangle(Math.Max(0, minX), Math.Max(0, minY), Math.Max(1, maxX - minX + step), Math.Max(1, maxY - minY + step));
                if (!motion) motionSince = DateTime.UtcNow.Ticks;
                motion = true;
            }
            else
            {
                if (motion) { motion = false; motionRect = Rectangle.Empty; }
            }
            // 变化事件：motion 翻转 或 持续变化每 3s（抑制刷屏）
            long now = DateTime.UtcNow.Ticks;
            if (m && ((now - lastChangeEventAt) / (long)TimeSpan.TicksPerSecond >= 3 || !everDetected))
            {
                lastChangeEventAt = now;
                everDetected = true;
                try { Program.Event("change", new { ratio = Math.Round(ratio, 4), rect = new { x = motionRect.X, y = motionRect.Y, w = motionRect.Width, h = motionRect.Height } }); Interlocked.Increment(ref changeEmits); } catch (Exception exEv) { LastChangeError = exEv.GetType().Name + ": " + exEv.Message; }
            }
        }
        return changes;
    }

    static int gen;

    static void Loop(int myGen)
    {
        long lastSeen = 0;
        long lastTick = 0;
        int steady = 0;   // 连续静止帧计数（降速迟滞）
        int active = 0;   // 连续运动帧计数（升速迟滞）
        while (watching)
        {
            var t0 = Stopwatch.StartNew();
            try
            {
                var buf = FrameHub.WaitNext(lastSeen, 250, out int w, out int h, out long s, out _);
                if (buf == null) { continue; }
                lastSeen = s;
                lock (Overlay.Sync)
                {
                    Overlay.frame = buf;
                    Overlay.fw = w; Overlay.fh = h;
                    Overlay.frameStamp = unchecked(Overlay.frameStamp + 1);   // 换帧计数：驱动按需重绘
                    long now = DateTime.UtcNow.Ticks;
                    if (lastTick > 0)
                    {
                        double gapMs = (now - lastTick) / (double)TimeSpan.TicksPerMillisecond;
                        Overlay.fps = 1000.0 / Math.Max(1, gapMs);
                    }
                    lastTick = now;
                }
                bool before = motion;
                loopFrames++;
                DetectMotion(buf, w, h);
                // 迟滞调速：连续运动→快模式；连续静止→慢模式
                if (motion) { active++; steady = 0; } else { steady++; active = 0; }
                // 自适应间隔（AIMD）：变化→乘性加速，连续静止→乘性减速。
                // 不绑死任何一个值：实测同一场景 120ms 有效、500/900ms 反而 0（内容节拍，
                // 某些间隔正好踩在同一姿态），所以固定间隔必然有"盲区"，让它自己浮动。
                const int MinMs = 120;    // 实测再快只会重复读旧帧
                const int MinMs2 = 200;   // 与 change 事件联动时的下限（防自身界面刷满 CPU）
                const int MaxMs = 1600;   // 再慢就跟不上内容切换
                // 加速判据必须与 change 事件同源，否则会出现「motion=true 却一直减速到 1600ms，
                // 于是 change 事件 4 秒才一个」的矛盾（实测踩过）。
                // motion 本身已包含 windowSum>=12 的细粒度判定，直接用它；
                // 下限提到 200ms 防 CPU（120ms 时全屏观察会被自身界面刷满）。
                if (motion) curMs = (int)Math.Max(MinMs2, curMs * 0.7);
                else if (steady >= 2) curMs = (int)Math.Min(MaxMs, curMs * 1.4);
                int sleep = curMs - (int)t0.ElapsedMilliseconds;
                Thread.Sleep(Math.Max(10, sleep));
            }
            catch { Thread.Sleep(20); }
        }
    }

    public static string DiffText(string prev, string cur) {
        if (string.IsNullOrEmpty(prev)) return cur;
        if (string.IsNullOrEmpty(cur)) return "";
        if (cur.StartsWith(prev)) return cur.Substring(prev.Length);
        if (prev.StartsWith(cur)) return "";
        int p = 0; while (p < prev.Length && p < cur.Length && prev[p] == cur[p]) p++;
        int s = 0; while (s < prev.Length - p && s < cur.Length - p && prev[prev.Length - 1 - s] == cur[cur.Length - 1 - s]) s++;
        string mid = cur.Substring(p, cur.Length - p - s);
        return mid.Length > 0 ? mid : cur.Substring(Math.Max(0, cur.Length - 200));
    }

    public static void SetFocus(Rectangle rect) { lock (SyncLock) { focusRect = rect; lastOcrText = ""; } }
    public static Rectangle FocusRect { get { lock (SyncLock) return focusRect; } }

    public static object Snapshot()
    {
        lock (SyncLock)
        {
            int sw = Gdi.ScreenW(), sh = Gdi.ScreenH();
            // 焦点模式：即使当前帧无"新运动"，也对焦点区做 OCR（获得当前文本快照）
            var r = motionRect;
            bool useFocus = !focusRect.IsEmpty;
            Rectangle ocrRect = useFocus ? focusRect : (motion && !r.IsEmpty ? r : Rectangle.Empty);
            if (ocrRect.IsEmpty)
                return new { motion = motion, ratio = Math.Round(motionRatio, 4), text = "", chars = 0, normalized = false };
            try
            {
                int x = Math.Max(0, ocrRect.X - 8), y = Math.Max(0, ocrRect.Y - 8);
                int w = Math.Min(sw - x, ocrRect.Width + 16), h = Math.Min(sh - y, ocrRect.Height + 16);
                var (buf, fw, fh) = Gdi.CaptureOwn(x, y, w, h);
                var res = Ocr.Run(buf, fw, fh, 2.0);
                var items = (res.TryGetValue("items", out var iv) && iv is List<Dictionary<string, object>> list) ? list : new List<Dictionary<string, object>>();
                var texts = items.Select(t => t.TryGetValue("text", out var tv) ? Convert.ToString(tv) : "").Where(s => !string.IsNullOrEmpty(s)).ToList();
                string joined = string.Join(" | ", texts);
                if (joined.Length > 1200) joined = joined.Substring(0, 1200) + "…";
                string added = DiffText(lastOcrText, joined);
                bool changed = added != joined || added.Length > 0;
                lastOcrText = joined;
                int chars = 0; foreach (var t in texts) chars += t.Length;
                return new { motion = motion, ratio = Math.Round(motionRatio, 4), rect = new { x = ocrRect.X, y = ocrRect.Y, w = ocrRect.Width, h = ocrRect.Height }, text = joined, added, chars, changed, ms = (int)(res.TryGetValue("ms", out var mv) ? Convert.ToDouble(mv) : 0) };
            }
            catch (Exception e) { return new { motion = motion, ratio = Math.Round(motionRatio, 4), text = "(ocr 失败: " + e.Message + ")", chars = 0, changed = false, ms = 0 }; }
        }
    }


}
// ============ 连续解读（持续获取 + 变化区域 OCR + 内容/噪声分类） ============
static class Interpret
{
    static Thread thread;
    static volatile bool running;
    static int intervalMs = 800;
    static Rectangle region = Rectangle.Empty;      // 空=自动检测变化区域
    static readonly object L = new object();
    static byte[] prevBuf; static int pw, ph;
    static string lastText = "";
    static long ticks, ocrRuns, totalOcrMs;
    static string lastKind = "idle", lastAdded = "", lastError = "", lastTextNow = "";
    static int lastDiffChanges;
    static long lastDiffMs, lastCaptureMs;
    static readonly List<long> ocrSamples = new List<long>();
    static readonly List<Dictionary<string, object>> history = new List<Dictionary<string, object>>();

    public static bool Running => running;

    public static void Start(int ms, Rectangle? r)
    {
        intervalMs = Math.Max(100, ms);
        if (running) { lock (L) region = r ?? Rectangle.Empty; return; }
        lock (L)
        {
            region = r ?? Rectangle.Empty; history.Clear(); lastText = ""; lastKind = "idle";
            lastAdded = ""; lastError = ""; lastTextNow = "";
            ticks = 0; ocrRuns = 0; totalOcrMs = 0; prevBuf = null;
        }
        running = true;
        gen++;
        int myGen = gen;
        FrameHub.Acquire();
        thread = new Thread(() => Loop(myGen)) { IsBackground = true };
        thread.Start();
    }

    public static void Stop() { running = false; gen++; FrameHub.Release(); }

    static long Percentile(int p)
    {
        lock (L)
        {
            if (ocrSamples.Count == 0) return 0;
            var arr = ocrSamples.ToArray();
            Array.Sort(arr);
            int idx = (int)Math.Ceiling(p / 100.0 * arr.Length) - 1;
            if (idx < 0) idx = 0;
            if (idx >= arr.Length) idx = arr.Length - 1;
            return arr[idx];
        }
    }

    public static object Status(int limit)
    {
        lock (L)
        {
            int n = Math.Min(limit, history.Count);
            var hist = history.GetRange(history.Count - n, n);
            return new Dictionary<string, object> {
                { "running", running }, { "intervalMs", intervalMs },
                { "ticks", ticks }, { "ocrRuns", ocrRuns },
                { "avgOcrMs", ocrRuns > 0 ? Math.Round((double)totalOcrMs / ocrRuns, 1) : 0 },
                { "kind", lastKind }, { "added", lastAdded }, { "diffChanges", lastDiffChanges },
                { "fps", Math.Round(FrameHub.Fps, 1) },
                { "captureMs", lastCaptureMs > 0 ? lastCaptureMs : FrameHub.LastCaptureMs },
                { "avgCaptureMs", Math.Round(FrameHub.AvgCaptureMs, 1) },
                { "diffMs", lastDiffMs },
                { "ocrP50Ms", Percentile(50) }, { "ocrP90Ms", Percentile(90) },
                { "textLen", lastTextNow.Length },
                { "text", lastTextNow.Length > 600 ? lastTextNow.Substring(0, 600) : lastTextNow },
                { "error", lastError }, { "history", hist },
            };
        }
    }

    // 粗粒度帧差（步长 32px）：返回变化包围盒；无变化返回 Empty
    static Rectangle DiffRect(byte[] buf, int w, int h)
    {
        const int step = 32; const int chTh = 24;
        if (prevBuf == null || pw != w || ph != h) { prevBuf = (byte[])buf.Clone(); pw = w; ph = h; return Rectangle.Empty; }
        int minX = int.MaxValue, minY = int.MaxValue, maxX = -1, maxY = -1, changes = 0;
        for (int y = 0; y + step <= h; y += step)
            for (int x = 0; x + step <= w; x += step)
            {
                int off = (y * w + x) * 4;
                if (Math.Abs(buf[off] - prevBuf[off]) > chTh || Math.Abs(buf[off + 1] - prevBuf[off + 1]) > chTh || Math.Abs(buf[off + 2] - prevBuf[off + 2]) > chTh)
                {
                    changes++;
                    if (x < minX) minX = x; if (y < minY) minY = y;
                    if (x > maxX) maxX = x; if (y > maxY) maxY = y;
                }
            }
        System.Buffer.BlockCopy(buf, 0, prevBuf, 0, buf.Length);
        lastDiffChanges = changes;
        if (changes == 0) return Rectangle.Empty;
        return new Rectangle(Math.Max(0, minX), Math.Max(0, minY), Math.Max(1, maxX - minX + step), Math.Max(1, maxY - minY + step));
    }

    static Rectangle Clamp(Rectangle r, int sw, int sh)
    {
        int x = Math.Max(0, Math.Min(r.X, sw - 1)), y = Math.Max(0, Math.Min(r.Y, sh - 1));
        int w = Math.Max(1, Math.Min(r.Width, sw - x)), h = Math.Max(1, Math.Min(r.Height, sh - y));
        return new Rectangle(x, y, w, h);
    }

    static int gen;

    static void Loop(int myGen)
    {
        long lastSeen = 0;
        int sw = Gdi.ScreenW(), sh = Gdi.ScreenH();
        while (running && myGen == gen)
        {
            var t0 = Stopwatch.StartNew();
            try
            {
                var frame = FrameHub.WaitNext(lastSeen, 250, out int w, out int h, out long s, out _);
                if (frame == null) { continue; }
                lastSeen = s;
                var d0 = Stopwatch.StartNew();
                Rectangle rect;
                lock (L) rect = region;
                if (!rect.IsEmpty) rect = Clamp(rect, sw, sh);
                else
                {
                    var dr = DiffRect(frame, w, h);
                    if (dr.IsEmpty) { lock (L) lastKind = "idle"; }
                    // 帧可能是快档缩略图：这里拿到的 dr 是帧坐标，直接当屏幕坐标去截屏会截错区域
                    rect = dr.IsEmpty ? dr : Gdi.FrameRectToScreen(dr, w, h);
                }
                long diffMs = d0.ElapsedMilliseconds;
                if (!rect.IsEmpty)
                {
                    int pad = 12;
                    int x = Math.Max(0, rect.X - pad), y = Math.Max(0, rect.Y - pad);
                    int cw = Math.Min(sw - x, rect.Width + pad * 2), ch = Math.Min(sh - y, rect.Height + pad * 2);
                    var (rb, rw, rh) = Gdi.CaptureOwn(x, y, cw, ch);
                    // 区域限幅：大区域降 scale + 限制识别框数（控制单次 OCR 预算）
                    long area = (long)cw * ch;
                    double scale = 1.5;
                    int maxBoxes = 0;
                    if (area > 700000) { scale = 1.0; maxBoxes = 60; }
                    else if (area > 350000) { scale = 1.2; maxBoxes = 120; }
                    var res = Ocr.Run(rb, rw, rh, scale, maxBoxes);
                    var items = (res.TryGetValue("items", out var iv) && iv is List<Dictionary<string, object>> list) ? list : new List<Dictionary<string, object>>();
                    var texts = items.Select(t => t.TryGetValue("text", out var tv) ? Convert.ToString(tv) : "").Where(t => !string.IsNullOrEmpty(t)).ToList();
                    string joined = string.Join(" | ", texts);
                    if (joined.Length > 1200) joined = joined.Substring(0, 1200);
                    string added = joined == lastText ? "" : Watch.DiffText(lastText, joined);
                    string kind = joined == lastText ? "dynamic_noise" : (added.Length > 0 ? "content_change" : "text_shift");
                    double ocrMs = res.TryGetValue("ms", out var mv) ? Convert.ToDouble(mv) : 0;
                    lock (L)
                    {
                        lastText = joined; lastTextNow = joined; lastAdded = added; lastKind = kind;
                        ocrRuns++; totalOcrMs += (long)ocrMs;
                        lastDiffMs = diffMs; lastCaptureMs = FrameHub.LastCaptureMs;
                        ocrSamples.Add((long)ocrMs);
                        if (ocrSamples.Count > 200) ocrSamples.RemoveAt(0);
                        history.Add(new Dictionary<string, object> {
                            { "t", DateTime.Now.ToString("HH:mm:ss.fff") }, { "kind", kind },
                            { "added", added.Length > 200 ? added.Substring(0, 200) : added },
                            { "textLen", joined.Length }, { "ocrMs", Math.Round(ocrMs, 0) },
                            { "diffMs", diffMs }, { "boxes", items.Count },
                            { "rect", new { x, y, w = cw, h = ch } },
                        });
                        if (history.Count > 300) history.RemoveAt(0);
                    }
                }
                else { lock (L) { lastDiffMs = diffMs; lastCaptureMs = FrameHub.LastCaptureMs; } }
                ticks++;
            }
            catch (Exception e) { lock (L) lastError = e.Message; }
            int sleep = intervalMs - (int)t0.ElapsedMilliseconds;
            Thread.Sleep(Math.Max(20, sleep));
        }
    }
}

// ============ 实时逐帧识别（Infer）：每一帧都送识别，结果流式输出 ============
static class Infer
{
    static Thread thread;
    static volatile bool running;
    static int maxBoxes = 60;
    static bool objects;
    static bool sceneMode;
    static bool accurateDetect;
    static bool facesMode;
    static int sceneEvery = 8, faceEvery = 4;
    static long frameNo;
    static readonly object L = new object();
    static string latestText = "", latestErr = "";
    static long latestSeq;
    // ==== 帧账本：识别速率跟随实际产出帧率，不静默丢帧 ====
    static long lastRecognizeAt;
    static long ledgerStaticSkips;   // 静止时按省电策略主动跳过的帧（已记账）
    static long ledgerBusySkips;     // 识别跟不上时落后的帧（已记账）
    static long recognizeCount;      // 真正执行识别的帧数
    static long recognizeStartTicks;
    public const int RecognizeIntervalStaticMs = 250;   // 静止：4fps 兜底（活跃/全速模式下不节流）
    static volatile bool fullRateMode;                  // true=不做静止节流，每帧都识别（追 30fps）
    public static void SetFullRate(bool on) { fullRateMode = on; }
    static int latestOcrMs, latestBoxes, latestHits, latestMiss;
    static int latestObjMs, latestObjCount;
    static string latestScene; static int latestSceneMs; static List<Dictionary<string, object>> latestSceneLabels;
    static List<Dictionary<string, object>> latestFaces = new List<Dictionary<string, object>>();
    static int latestFaceMs, latestFaceCount;
    static string latestUnderstanding = "", latestFgTitle = "", prevFgTitle = "";
    static List<Dictionary<string, object>> latestObjects = new List<Dictionary<string, object>>();
    static long seen, processed, dropped, staticSkipped, staticHeartbeats, totalOcrMs;
    static readonly List<long> samples = new List<long>();
    static readonly List<Dictionary<string, object>> history = new List<Dictionary<string, object>>();
    static double fps;

    sealed class Track
    {
        public int Id; public string Label = "", LabelZh = "", Color = "", Identity = "";
        public float Conf; public double X, Y, W, H; public int Miss; public bool Matched;
    }
    static readonly List<Track> tracks = new List<Track>();
    static int nextTrackId = 1;
    static List<string> latestChanges = new List<string>();
    static readonly List<string> changeLog = new List<string>();
    static byte[] prevInferBuf;
    static int piw, pih;
    static int staticCount = 0;
    static int lastChanges = 0;
    static bool isMotionActive = true;

    static int DetectMotion(byte[] buf, int w, int h)
    {
        const int step = 32; const int chTh = 24;
        if (prevInferBuf == null || piw != w || pih != h || prevInferBuf.Length != buf.Length)
        {
            prevInferBuf = (byte[])buf.Clone();
            piw = w; pih = h;
            return 999;
        }
        int changes = 0;
        for (int y = 0; y + step <= h; y += step)
        {
            for (int x = 0; x + step <= w; x += step)
            {
                int off = (y * w + x) * 4;
                if (Math.Abs(buf[off] - prevInferBuf[off]) > chTh ||
                    Math.Abs(buf[off + 1] - prevInferBuf[off + 1]) > chTh ||
                    Math.Abs(buf[off + 2] - prevInferBuf[off + 2]) > chTh)
                {
                    changes++;
                }
            }
        }
        System.Buffer.BlockCopy(buf, 0, prevInferBuf, 0, buf.Length);
        return changes;
    }

    public static bool Running => running;

    public static void Start(int boxes, bool withObjects, bool withScene, bool accurate, bool withFaces = false, int sceneEveryIn = 8, int faceEveryIn = 4)
    {
        lock (L)
        {
            maxBoxes = boxes > 0 ? boxes : 60;
            sceneEvery = sceneEveryIn > 0 ? sceneEveryIn : 8;
            faceEvery = faceEveryIn > 0 ? faceEveryIn : 4;
            objects = withObjects;
            sceneMode = withScene;
            accurateDetect = accurate;
            facesMode = withFaces;
            if (!running)
            {
                frameNo = 0;
                latestScene = null; latestSceneMs = 0; latestSceneLabels = null;
                latestFaces = new List<Dictionary<string, object>>();
                latestFaceMs = 0; latestFaceCount = 0; latestUnderstanding = ""; latestFgTitle = ""; prevFgTitle = "";
                history.Clear(); samples.Clear();
                seen = processed = dropped = staticSkipped = staticHeartbeats = totalOcrMs = 0;
                latestText = ""; latestErr = ""; fps = 0;
                changeLog.Clear(); tracks.Clear(); nextTrackId = 1; latestChanges = new List<string>();
                prevInferBuf = null; piw = pih = 0; staticCount = 0; lastChanges = 0; isMotionActive = true;
            }
        }
        if (withScene || withObjects) ClipScene.WarmupAsync();
        if (running) return;
        running = true;
        gen++;
        int myGen = gen;
        FrameHub.Acquire();
        thread = new Thread(() => Loop(myGen)) { IsBackground = true };
        thread.Start();
    }

    public static void Stop() { running = false; gen++; FrameHub.Release(); }

    static double IouDet(System.Collections.Generic.Dictionary<string, object> d, Track t)
    {
        double x1 = Convert.ToDouble(d["x"]), y1 = Convert.ToDouble(d["y"]);
        double w1 = Convert.ToDouble(d["w"]), h1 = Convert.ToDouble(d["h"]);
        double ix1 = Math.Max(x1, t.X), iy1 = Math.Max(y1, t.Y);
        double ix2 = Math.Min(x1 + w1, t.X + t.W), iy2 = Math.Min(y1 + h1, t.Y + t.H);
        double iw = Math.Max(0, ix2 - ix1), ih = Math.Max(0, iy2 - iy1);
        double inter = iw * ih;
        double ua = w1 * h1 + t.W * t.H - inter;
        return ua <= 0 ? 0 : inter / ua;
    }

    static (List<Dictionary<string, object>>, List<string>) UpdateTracks(List<Dictionary<string, object>> dets, int fw, int fh)
    {
        var changes = new List<string>();
        long frameArea = Math.Max(1, (long)fw * fh);
        foreach (var t in tracks) t.Matched = false;
        var outList = new List<Dictionary<string, object>>();
        foreach (var d in dets)
        {
            double area = Convert.ToDouble(d["w"]) * Convert.ToDouble(d["h"]);
            if (area > frameArea * 0.70) continue;   // UI 大窗口误报过滤
            string label = Convert.ToString(d["label"]);
            int best = -1; double bestIou = 0;
            for (int j = 0; j < tracks.Count; j++)
            {
                var t = tracks[j];
                if (t.Miss > 3 || t.Label != label) continue;
                double iou = IouDet(d, t);
                if (iou > bestIou) { bestIou = iou; best = j; }
            }
            if (best >= 0 && bestIou > 0.40)
            {
                var t = tracks[best];
                double dx = Convert.ToDouble(d["x"]) - t.X, dy = Convert.ToDouble(d["y"]) - t.Y;
                if (Math.Abs(dx) > 10 || Math.Abs(dy) > 10) changes.Add((t.Identity != "" ? t.Identity : t.LabelZh) + "#" + t.Id + " 移动");
                t.Conf = (float)Convert.ToDouble(d["conf"]);
                t.X = Convert.ToDouble(d["x"]); t.Y = Convert.ToDouble(d["y"]);
                t.W = Convert.ToDouble(d["w"]); t.H = Convert.ToDouble(d["h"]);
                t.Color = Convert.ToString(d["color"]); t.Miss = 0; t.Matched = true;
                t.Identity = d.ContainsKey("identity") ? Convert.ToString(d["identity"]) : (d.ContainsKey("unknownId") ? Convert.ToString(d["unknownId"]) : "");
                d["id"] = t.Id;
            }
            else
            {
                var t = new Track {
                    Id = nextTrackId++, Label = label,
                    LabelZh = Convert.ToString(d["labelZh"]), Color = Convert.ToString(d["color"]),
                    Conf = (float)Convert.ToDouble(d["conf"]),
                    X = Convert.ToDouble(d["x"]), Y = Convert.ToDouble(d["y"]),
                    W = Convert.ToDouble(d["w"]), H = Convert.ToDouble(d["h"]),
                    Miss = 0, Matched = true,
                };
                t.Identity = d.ContainsKey("identity") ? Convert.ToString(d["identity"]) : (d.ContainsKey("unknownId") ? Convert.ToString(d["unknownId"]) : "");
                tracks.Add(t);
                changes.Add((t.Identity != "" ? t.Identity : t.LabelZh) + "#" + t.Id + " 出现");
                d["id"] = t.Id;
            }
            outList.Add(d);
        }
        for (int j = tracks.Count - 1; j >= 0; j--)
        {
            var t = tracks[j];
            if (t.Matched) continue;
            t.Miss++;
            if (t.Miss > 2) { changes.Add((t.Identity != "" ? t.Identity : t.LabelZh) + "#" + t.Id + " 消失"); tracks.RemoveAt(j); }
        }
        return (outList, changes);
    }

    // ===== 高速识别：ROI 增量 =====
    // 只在"画面真正变化的矩形"内做 det+rec，未变区域复用上一次的文本框。
    static byte[] _prevFrame; static int _prevW, _prevH;
    static List<Dictionary<string, object>> _prevItems = new List<Dictionary<string, object>>();
    static long roiReuse, roiPartial, roiFull;

    struct Rect { public int X, Y, W, H; }

    // 网格采样帧差 → 变化包围盒（null 表示无变化）
    static Rect? DiffRect(byte[] a, byte[] b, int w, int h)
    {
        if (a == null || _prevW != w || _prevH != h) return null;
        const int step = 16; const int th = 24;
        int minX = int.MaxValue, minY = int.MaxValue, maxX = -1, maxY = -1;
        int stride = w * 4;
        for (int y = 0; y < h; y += step)
        {
            int rowOff = y * stride;
            for (int x = 0; x < w; x += step)
            {
                int off = rowOff + x * 4;
                if (off + 2 >= b.Length || off + 2 >= a.Length) continue;
                int db = Math.Abs(b[off] - a[off]);
                int dg = Math.Abs(b[off + 1] - a[off + 1]);
                int dr = Math.Abs(b[off + 2] - a[off + 2]);
                if (db > th || dg > th || dr > th)
                {
                    if (x < minX) minX = x; if (y < minY) minY = y;
                    if (x > maxX) maxX = x; if (y > maxY) maxY = y;
                }
            }
        }
        if (maxX < 0) return new Rect { X = 0, Y = 0, W = 0, H = 0 };  // 无变化
        return new Rect { X = minX, Y = minY, W = Math.Min(w - minX, maxX - minX + step), H = Math.Min(h - minY, maxY - minY + step) };
    }

    static byte[] CropBgra(byte[] src, int sw, int sh, Rect r)
    {
        var dst = new byte[r.W * r.H * 4];
        int sStride = sw * 4, dStride = r.W * 4;
        for (int y = 0; y < r.H; y++)
        {
            int sy = r.Y + y; if (sy < 0 || sy >= sh) continue;
            Buffer.BlockCopy(src, sy * sStride + r.X * 4, dst, y * dStride, dStride);
        }
        return dst;
    }

    // 合并：ROI 外沿用旧框，ROI 内用新框（新框坐标 + ROI 偏移）
    static List<Dictionary<string, object>> MergeItems(List<Dictionary<string, object>> prevItems, List<Dictionary<string, object>> newItems, Rect roi)
    {
        var outList = new List<Dictionary<string, object>>();
        foreach (var it in prevItems)
        {
            var rr = it["rect"] as Dictionary<string, object>;
            if (rr == null) continue;
            int cx = Convert.ToInt32(rr["x"]) + Convert.ToInt32(rr["w"]) / 2;
            int cy = Convert.ToInt32(rr["y"]) + Convert.ToInt32(rr["h"]) / 2;
            bool inside = cx >= roi.X && cx < roi.X + roi.W && cy >= roi.Y && cy < roi.Y + roi.H;
            if (!inside) outList.Add(it);
        }
        foreach (var it in newItems)
        {
            var rr = it["rect"] as Dictionary<string, object>;
            if (rr == null) continue;
            rr["x"] = Convert.ToInt32(rr["x"]) + roi.X;
            rr["y"] = Convert.ToInt32(rr["y"]) + roi.Y;
            outList.Add(it);
        }
        outList.Sort((p, q) =>
        {
            var a1 = p["rect"] as Dictionary<string, object>; var b1 = q["rect"] as Dictionary<string, object>;
            int ay = a1 != null ? Convert.ToInt32(a1["y"]) : 0; int by = b1 != null ? Convert.ToInt32(b1["y"]) : 0;
            if (ay != by) return ay - by;
            int ax = a1 != null ? Convert.ToInt32(a1["x"]) : 0; int bx = b1 != null ? Convert.ToInt32(b1["x"]) : 0;
            return ax - bx;
        });
        return outList;
    }

    // ===== 分块轮转识别：30fps 预算下，每帧只识别一块（优先变化最大的块）=====
    const int TileCols = 8, TileRows = 6;
    static readonly long[] TileScore = new long[TileCols * TileRows];
    static readonly long[] TileLastAt = new long[TileCols * TileRows];
    static int TileCursor;
    static long TileRounds;

    // 统计每块的变化采样点数（16px 网格，开销 ~1-2ms）
    static void UpdateTileScores(byte[] prev, byte[] cur, int w, int h)
    {
        for (int i = 0; i < TileScore.Length; i++) TileScore[i] = 0;
        if (prev == null) return;
        const int step = 16, th = 24;
        int stride = w * 4;
        int tw = Math.Max(1, w / TileCols), thh = Math.Max(1, h / TileRows);
        for (int y = 0; y < h; y += step)
        {
            int rowOff = y * stride;
            int ty = Math.Min(TileRows - 1, y / thh);
            for (int x = 0; x < w; x += step)
            {
                int off = rowOff + x * 4;
                if (off + 2 >= cur.Length || off + 2 >= prev.Length) continue;
                if (Math.Abs(cur[off] - prev[off]) > th || Math.Abs(cur[off + 1] - prev[off + 1]) > th || Math.Abs(cur[off + 2] - prev[off + 2]) > th)
                    TileScore[ty * TileCols + Math.Min(TileCols - 1, x / tw)]++;
            }
        }
    }

    // 选块：变化最大者优先；都无变化则轮转（保证全屏最终覆盖）
    static int PickTile(long now)
    {
        int best = -1; long bestScore = 0;
        for (int i = 0; i < TileScore.Length; i++)
        {
            if (TileScore[i] > bestScore) { bestScore = TileScore[i]; best = i; }
        }
        if (best >= 0 && bestScore > 3) return best;
        TileCursor = (TileCursor + 1) % (TileCols * TileRows);
        return TileCursor;
    }

    static long Pct(int p)
    {
        if (samples.Count == 0) return 0;
        var a = samples.ToArray(); Array.Sort(a);
        int i = (int)Math.Ceiling(p / 100.0 * a.Length) - 1;
        if (i < 0) i = 0; if (i >= a.Length) i = a.Length - 1;
        return a[i];
    }

    public static object Status(int limit)
    {
        lock (L)
        {
            int n = Math.Min(limit, history.Count);
            var hist = history.GetRange(history.Count - n, n);
            return new Dictionary<string, object> {
                { "running", running }, { "fps", Math.Round(fps, 1) }, { "motion", isMotionActive }, { "motionChanges", lastChanges },
                { "framesSeen", seen }, { "framesProcessed", processed }, { "framesDropped", dropped }, { "staticSkipped", staticSkipped }, { "staticHeartbeats", staticHeartbeats },
                { "ledger", new Dictionary<string, object> {
                    { "framesConsumed", seen }, { "recognized", recognizeCount },
                    { "skippedStatic", ledgerStaticSkips }, { "skippedBusy", ledgerBusySkips },
                    { "staticRecognizeIntervalMs", RecognizeIntervalStaticMs },
                    { "recognizeHz", recognizeStartTicks > 0 ? Math.Round(recognizeCount * 1000.0 / Math.Max(1, Environment.TickCount64 - recognizeStartTicks), 2) : 0 },
                    { "ledgerBalanced", seen == recognizeCount + ledgerStaticSkips + ledgerBusySkips },
                    { "mode", isMotionActive ? "active" : "static" }, { "fullRate", fullRateMode },
                    { "roiReuse", roiReuse }, { "roiPartial", roiPartial }, { "roiFull", roiFull },
                    { "tiles", TileCols * TileRows }, { "tileRounds", TileRounds } } },
                { "avgOcrMs", processed > 0 ? Math.Round((double)totalOcrMs / processed, 1) : 0 },
                { "ocrP50Ms", Pct(50) }, { "ocrP90Ms", Pct(90) },
                { "latest", new Dictionary<string, object> {
                    { "seq", latestSeq }, { "ocrMs", latestOcrMs }, { "boxes", latestBoxes },
                    { "recHits", latestHits }, { "recMiss", latestMiss },
                    { "text", latestText.Length > 400 ? latestText.Substring(0, 400) : latestText },
                    { "objects", latestObjects.GetRange(0, Math.Min(latestObjects.Count, 20)) },
                    { "objectCount", latestObjCount }, { "objectMs", latestObjMs },
                    { "changes", latestChanges.ToArray() }, { "tracks", tracks.Count },
                    { "changesRecent", changeLog.GetRange(Math.Max(0, changeLog.Count - 10), Math.Min(10, changeLog.Count)) },
                    { "scene", latestScene }, { "sceneMs", latestSceneMs },
                    { "sceneLabels", latestSceneLabels },
                    { "faces", latestFaces.GetRange(0, Math.Min(latestFaces.Count, 20)) },
                    { "faceCount", latestFaceCount }, { "faceMs", latestFaceMs },
                    { "fgTitle", latestFgTitle },
                    { "understanding", latestUnderstanding } } },
                { "error", latestErr }, { "history", hist },
            };
        }
    }

    static int gen;

    static void Loop(int myGen)
    {
        long lastSeen = 0;
        long fpsTs = Environment.TickCount64, fpsCount = 0;
        while (running && myGen == gen)
        {
            var frame = FrameHub.WaitNext(lastSeen, 300, out int w, out int h, out long seq, out _);
            if (frame == null) { lock (L) latestErr = "等待新帧超时（采集已停止？）"; continue; }
            long skipped = seq - lastSeen - 1;
            lastSeen = seq;
            int changes = DetectMotion(frame, w, h);
            bool needInitialScene = sceneMode && string.IsNullOrEmpty(latestScene) && ClipScene.IsReady;
            bool isStatic = changes <= 2 && !needInitialScene;
            lock (L) { lastChanges = changes; isMotionActive = !isStatic; }
            long nowTick = Environment.TickCount64;
            if (isStatic)
            {
                staticCount++;
                // 自适应识别节奏：静止时只保证 1fps 识别（能力有限就按实际速度，不硬撑），
                // 但采集继续运行，被跳过的帧全部记账，信息链不断裂。
                if (!fullRateMode && (nowTick - lastRecognizeAt) < RecognizeIntervalStaticMs)
                {
                    FrameHub.SetLoad(true);
                    lock (L)
                    {
                        seen += skipped + 1;
                        staticSkipped++;
                        ledgerStaticSkips += skipped + 1;
                        latestSeq = seq;
                        long nowSkip = Environment.TickCount64;
                        if (nowSkip - fpsTs >= 1000) { fps = fpsCount * 1000.0 / Math.Max(1, nowSkip - fpsTs); fpsTs = nowSkip; fpsCount = 0; }
                    }
                    continue;
                }
            }
            else
            {
                staticCount = 0;      // 活跃：跟随全量帧，不节流
            }
            lastRecognizeAt = nowTick;
            FrameHub.SetLoad(isStatic);

            // 高效利用硬件：走到这里的静止帧是「心跳帧」——只做小预算 OCR 维持最新文本，
            // 跳过 YOLO / CLIP 场景 / 动漫脸等昂贵推理，避免静止画面空烧 GPU。
            bool heartbeat = isStatic;
            if (heartbeat) staticHeartbeats++;
            int ocrBudget = heartbeat ? System.Math.Min(12, maxBoxes > 0 ? maxBoxes : 12) : maxBoxes;

            var t0 = Stopwatch.StartNew();
            try
            {
                // 高速档帧是半分辨率（用于连续性/变化检测）；识别需要全分辨率细节，这里补抓一次并本地化，
                // 避免共享缓冲被采集线程覆盖。
                int fullW = Gdi.ScreenW(), fullH = Gdi.ScreenH();
                if (w != fullW || h != fullH)
                {
                    var (fb, fw2, fh2) = Gdi.Capture(0, 0, fullW, fullH);
                    var local = new byte[fb.Length];
                    Buffer.BlockCopy(fb, 0, local, 0, fb.Length);
                    frame = local; w = fw2; h = fh2;
                }
                // ==== 高速识别：ROI 增量（det 是主要开销，只对变化区域跑）====
                Dictionary<string, object> res = null;
                List<Dictionary<string, object>> items;
                int hits = 0, miss = 0;
                UpdateTileScores(_prevFrame, frame, w, h);
                int tileIdx = PickTile(Environment.TickCount64);
                int tIdx = Math.Min(TileRows - 1, tileIdx / TileCols);
                int tIdxX = tileIdx % TileCols;
                int tw = Math.Max(1, w / TileCols), thh = Math.Max(1, h / TileRows);
                var rr = new Rect { X = tIdxX * tw, Y = tIdx * thh, W = Math.Min(tw, w - tIdxX * tw), H = Math.Min(thh, h - tIdx * thh) };
                const int tpad = 8;
                rr.X = Math.Max(0, rr.X - tpad); rr.Y = Math.Max(0, rr.Y - tpad);
                rr.W = Math.Min(w - rr.X, rr.W + tpad * 2);
                rr.H = Math.Min(h - rr.Y, rr.H + tpad * 2);
                {
                    // 固定 320x320 输入：DirectML 对动态 shape 每帧重建 kernel，是当前最大的固定开销。
                    // 统一尺寸后 kernel 复用，单帧成本显著下降。
                    const int FIXW = 320, FIXH = 320;
                    int cw = Math.Min(rr.W, FIXW), chh = Math.Min(rr.H, FIXH);
                    var padded = new byte[FIXW * FIXH * 4];
                    int srcStride = w * 4, dstStride = FIXW * 4;
                    for (int yy = 0; yy < chh; yy++)
                    {
                        int sy = rr.Y + yy;
                        if (sy < 0 || sy >= h) break;
                        Buffer.BlockCopy(frame, sy * srcStride + rr.X * 4, padded, yy * dstStride, cw * 4);
                    }
                    bool skipDet = (frameNo % 10) != 0;     // 每 10 帧重检一次，其余帧只跑 rec（det 是大头）
                    res = PaddleOcr.RunStreaming(padded, FIXW, FIXH, ocrBudget, skipDet);
                    var subItems = (res.TryGetValue("items", out var iv2) && iv2 is List<Dictionary<string, object>> l2) ? l2 : new List<Dictionary<string, object>>();
                    items = MergeItems(_prevItems, subItems, rr);   // 只替换该块区域内的框，其余沿用
                    TileLastAt[tileIdx] = Environment.TickCount64;
                    roiPartial++;
                }
                if (TileScore[tileIdx] == 0) roiReuse++;
                if (++TileCursor >= TileScore.Length) TileCursor = 0;
                TileRounds++;
                if (res != null)
                {
                    hits = res.TryGetValue("recHits", out var hv) ? Convert.ToInt32(hv) : 0;
                    miss = res.TryGetValue("recMiss", out var mv2) ? Convert.ToInt32(mv2) : 0;
                }
                // 保存本次全屏帧供下次差分（frame 可能是复用缓冲，必须拷贝）
                if (_prevFrame == null || _prevW != w || _prevH != h) { _prevFrame = new byte[w * h * 4]; _prevW = w; _prevH = h; }
                Buffer.BlockCopy(frame, 0, _prevFrame, 0, Math.Min(frame.Length, _prevFrame.Length));
                _prevItems = items;
                int ocrMs = (int)t0.ElapsedMilliseconds;
                var texts = items.Select(t => t.TryGetValue("text", out var tv) ? Convert.ToString(tv) : "").Where(t => !string.IsNullOrEmpty(t)).ToList();
                string joined = string.Join(" | ", texts);
                if (joined.Length > 1200) joined = joined.Substring(0, 1200);
                frameNo++;
                string sceneTop = null; int sceneMs = 0; List<Dictionary<string, object>> sceneLabels = null;
                bool ranScene = false;
                if ((!heartbeat || string.IsNullOrEmpty(latestScene)) && sceneMode && ClipScene.IsReady && (frameNo == 1 || frameNo % sceneEvery == 0 || string.IsNullOrEmpty(latestScene)))
                {
                    try
                    {
                        var scRes = ClipScene.Run(frame, w, h, 5);
                        sceneTop = Convert.ToString(scRes["top"]);
                        sceneMs = scRes.TryGetValue("ms", out var sms) ? Convert.ToInt32(sms) : 0;
                        sceneLabels = scRes.TryGetValue("labels", out var sl) && sl is List<Dictionary<string, object>> sll ? sll : null;
                        ranScene = true;
                    }
                    catch { }
                }
                List<Dictionary<string, object>> faces = null; int faceMs = 0;
                bool ranFaces = false;
                if (!heartbeat && facesMode && (frameNo == 1 || frameNo % faceEvery == 0))
                {
                    try
                    {
                        var fr = AnimeFaceDetect.Run(frame, w, h, 0.25f, 20);
                        faces = fr.TryGetValue("faces", out var fv) && fv is List<Dictionary<string, object>> fl ? fl : null;
                        faceMs = fr.TryGetValue("ms", out var fms) ? Convert.ToInt32(fms) : 0;
                        ranFaces = true;
                    }
                    catch { }
                }
                List<Dictionary<string, object>> objItems = null; int objMs = 0;
                if (objects && !heartbeat)
                {
                    try
                    {
                        var objRes = YoloDetect.Run(frame, w, h, accurateDetect);
                        objItems = objRes.TryGetValue("items", out var oi) && oi is List<Dictionary<string, object>> ol ? ol : null;
                        objMs = objRes.TryGetValue("ms", out var oms) ? Convert.ToInt32(oms) : 0;
                        if (objItems != null && ClipScene.IsReady && CharId.Names().Count > 0)
                        {
                            foreach (var it in objItems)
                            {
                                if (Convert.ToString(it["label"]) != "person") continue;
                                if (!(Convert.ToDouble(it["conf"]) >= 0.55 && Convert.ToInt32(it["w"]) >= 60 && Convert.ToInt32(it["h"]) >= 90)) continue;
                                try
                                {
                                    var emb = ClipScene.Embed(frame, w, h, Convert.ToInt32(it["x"]), Convert.ToInt32(it["y"]), Convert.ToInt32(it["w"]), Convert.ToInt32(it["h"]));
                                    if (emb == null) continue;
                                    var (nm, sc, uid) = CharId.MatchOrUnknown(emb);
                                    if (nm != null) { it["identity"] = nm; it["identityScore"] = Math.Round(sc, 3); it["identityNote"] = CharId.NoteOf(nm); }
                                    else if (uid != null) { it["unknownId"] = uid; it["unknownScore"] = Math.Round(sc, 3); }
                                }
                                catch { }
                            }
                        }
                        if (objItems != null)
                        {
                            var (tr, ch) = UpdateTracks(objItems, w, h);
                            objItems = tr; latestChanges = ch;
                            if (ch.Count > 0)
                            {
                                lock (L)
                                {
                                    string ts = DateTime.Now.ToString("HH:mm:ss");
                                    foreach (var chg in ch) changeLog.Add(ts + " " + chg);
                                    while (changeLog.Count > 100) changeLog.RemoveAt(0);
                                }
                            }
                        }
                    }
                    catch { }
                }
                lock (L)
                {
                    seen += skipped + 1; processed++; dropped += Math.Max(0, skipped);
                    ledgerBusySkips += Math.Max(0, skipped); recognizeCount++;
                    if (recognizeStartTicks == 0) recognizeStartTicks = Environment.TickCount64;
                    totalOcrMs += ocrMs;
                    samples.Add(ocrMs); if (samples.Count > 200) samples.RemoveAt(0);
                    latestText = joined; latestSeq = seq; latestOcrMs = ocrMs; latestBoxes = items.Count;
                    latestHits = hits; latestMiss = miss; latestErr = "";
                    if (objItems != null) { latestObjects = objItems; latestObjCount = objItems.Count; latestObjMs = objMs; }
                    if (ranScene) { latestScene = sceneTop; latestSceneMs = sceneMs; latestSceneLabels = sceneLabels; }
                    if (ranFaces) { latestFaces = faces ?? new List<Dictionary<string, object>>(); latestFaceMs = faceMs; latestFaceCount = faces != null ? faces.Count : 0; }
                    // B3 & B4: 前台窗口切换检测 + 综合理解（窗口 + 场景 + 物体(含身份) + 动漫脸 + 文本）
                    string fgNow = Win.ForegroundTitle();
                    if (!string.IsNullOrEmpty(fgNow))
                    {
                        if (!string.IsNullOrEmpty(prevFgTitle) && fgNow != prevFgTitle)
                        {
                            string swMsg = "窗口切换 -> " + fgNow;
                            latestChanges.Add(swMsg);
                            // 这个列表是"本帧变化"的快照，Add 之后没人清 ⇒ 长会话里会一直长
                            // （每切一次前台窗口加一条）。跟 changeLog 一样留最近 20 条即可。
                            while (latestChanges.Count > 20) latestChanges.RemoveAt(0);
                            changeLog.Add(DateTime.Now.ToString("HH:mm:ss") + " " + swMsg);
                            while (changeLog.Count > 100) changeLog.RemoveAt(0);
                        }
                        prevFgTitle = fgNow;
                        latestFgTitle = fgNow;
                    }
                    var up = new List<string>();
                    if (!string.IsNullOrEmpty(latestFgTitle)) up.Add("窗口「" + latestFgTitle + "」");
                    if (!string.IsNullOrEmpty(latestScene)) up.Add(latestScene);
                    if (latestObjects.Count > 0)
                    {
                        var objs = latestObjects.GroupBy(o => Convert.ToString(o["labelZh"]))
                            .Select(g => g.Key + "×" + g.Count() + (g.Any(x => x.ContainsKey("identity") || x.ContainsKey("unknownId")) ? "(" + string.Join(",", g.Select(x => x.ContainsKey("identity") ? Convert.ToString(x["identity"]) : (x.ContainsKey("unknownId") ? Convert.ToString(x["unknownId"]) : "")).Where(nm => nm != "")) + ")" : ""))
                            .ToArray();
                        up.Add("物体:" + string.Join(",", objs));
                    }
                    if (latestFaceCount > 0) up.Add("动漫脸×" + latestFaceCount);
                    if (latestText.Length > 0)
                    {
                        string snip = latestText.Length > 40 ? latestText.Substring(0, 40) + "…" : latestText;
                        up.Add("文字「" + snip + "」");
                    }
                    latestUnderstanding = string.Join("；", up);
                    history.Add(new Dictionary<string, object> {
                        { "t", DateTime.Now.ToString("HH:mm:ss.fff") }, { "seq", seq },
                        { "ocrMs", ocrMs }, { "boxes", items.Count }, { "recHits", hits }, { "recMiss", miss },
                        { "textLen", joined.Length }, { "text", joined.Length > 200 ? joined.Substring(0, 200) : joined },
                        { "objCount", objItems != null ? objItems.Count : 0 }, { "objMs", objMs },
                        { "changes", latestChanges.ToArray() },
                        { "scene", latestScene }, { "sceneMs", latestSceneMs },
                        { "faceCount", latestFaceCount }, { "understanding", latestUnderstanding },
                    });
                    if (history.Count > 300) history.RemoveAt(0);
                    fpsCount++;
                    long now = Environment.TickCount64;
                    if (now - fpsTs >= 1000) { fps = fpsCount * 1000.0 / Math.Max(1, now - fpsTs); fpsTs = now; fpsCount = 0; }
                }
            }
            catch (Exception e) { lock (L) latestErr = e.Message; }
        }
    }
}

// ============ 预热状态（供 health 观测） ============
static class WarmState
{
    public static volatile bool Warming;
    public static volatile bool Done;
    public static long OcrMs, YoloMs, FaceMs, ClipMs, CommandMs;
}

// ============ main ============
class Program
{
    static bool locked = false;
    static readonly object Wl = new object();
    static readonly object LockObj = new object();
    const int HOTKEY_ID = 1;
    const uint VK_PAUSE = 0x13;
    const int WM_HOTKEY = 0x0312;

    static void WriteLine(string json)
    {
        lock (Wl)
        {
            // stdout 同样可能被父进程关掉（10054）——写失败只说明没人接了，
            // 绝不能让它变成未捕获异常把进程带走。
            try { Console.Out.WriteLine(json); Console.Out.Flush(); }
            catch { }
        }
    }
    public static void Event(string name, object data = null)
    {
        WriteLine(JsonSerializer.Serialize(new Dictionary<string, object> { { "event", name }, { "data", data ?? new { } } }));
    }

    static void HotkeyThread()
    {
        try
        {
            if (!Win.RegisterHotKey(IntPtr.Zero, HOTKEY_ID, 0, VK_PAUSE)) return;
            Win.MSG msg;
            while (Win.GetMessage(out msg, IntPtr.Zero, 0, 0) > 0)
            {
                if (msg.message == WM_HOTKEY && msg.wParam == (IntPtr)HOTKEY_ID)
                {
                    lock (LockObj) locked = !locked;
                    Event("hotkey", new { locked });
                }
                Win.TranslateMessage(ref msg);
                Win.DispatchMessage(ref msg);
            }
        }
        catch { }
    }

    // 调用方通过 {"force":true} 明确要求"现在就做，别让位"。
    // 为什么需要：本机存在持续的微小输入事件（实测 idle 在 0~700ms 之间跳），
    // 让位检查几乎总是失败，连续自动化（如连续画几笔）会被自己挡住。
    // 默认仍让位；只有调用方明确知道用户已授权时才传 force。
    // UIA 全树缓存（见 case "uia"）。注入类命令执行后必须清空——界面变了。
    static readonly Dictionary<long, (long at, object items)> UiaCache = new Dictionary<long, (long, object)>();
    static readonly object UiaCacheLock = new object();
    static void InvalidateUiaCache() { lock (UiaCacheLock) { UiaCache.Clear(); } }

    static bool _forceInject = false;

    static void GuardInject()
    {
        lock (LockObj)
        {
            if (locked) throw new Exception("LOCKED: 注入已锁定（热键或 stop 命令）");
        }
        InvalidateUiaCache();   // 即将注入 → 界面要变，UIA 缓存作废
        if (_forceInject) return;   // 显式 force：跳过让位（仍受 locked 约束）
        // 让位语义：用户点击审批"允许"按钮本身是输入活动，注入立即执行必然撞车。
        // 等待用户停止操作（IdleMs >= 阈值）再注入，最多等 5s；持续操作才报 USER_ACTIVE。
        const int minIdle = 300;
        const int timeoutMs = 5000;
        var sw = System.Diagnostics.Stopwatch.StartNew();
        while (Win.IdleMs() < minIdle)
        {
            if (sw.ElapsedMilliseconds > timeoutMs)
                throw new Exception("USER_ACTIVE: 用户持续操作输入设备（等待 " + (timeoutMs / 1000) + "s 超时），注入已让位；稍后重试");
            Thread.Sleep(50);
        }
    }

    static object Run(string cmd, JsonElement req)
    {
        // 每条命令先解析 force（一次设置，GuardInject 全局读）
        _forceInject = false;
        try
        {
            if (req.ValueKind == JsonValueKind.Object && req.TryGetProperty("force", out var pf)
                && (pf.ValueKind == JsonValueKind.True || (pf.ValueKind == JsonValueKind.String && pf.GetString() == "true")))
                _forceInject = true;
        }
        catch { }
        switch (cmd)
        {
            case "handshake":
                {
                    int sw = Gdi.ScreenW(), sh = Gdi.ScreenH();
                    return new { version = 1, cores = Environment.ProcessorCount, screen = new { w = sw, h = sh }, ocrLang = Ocr.Lang };
                }
            case "ping": return new { pong = true };
            case "crypto_dpapi":
                {
                    // 批量解 DPAPI blob（只读用途：Chromium v10 cookie 的主密钥封装 / 加密值）
                    var blobs = new List<object>();
                    if (req.TryGetProperty("blobs", out var pb) && pb.ValueKind == JsonValueKind.Array)
                    {
                        foreach (var it in pb.EnumerateArray())
                        {
                            string b64 = it.ValueKind == JsonValueKind.String ? it.GetString() : null;
                            if (string.IsNullOrEmpty(b64)) { blobs.Add(new { ok = false, error = "empty" }); continue; }
                            try
                            {
                                byte[] raw = Convert.FromBase64String(b64);
                                byte[] plain = Dpapi.Unprotect(raw, out int werr);
                                if (plain == null) blobs.Add(new { ok = false, error = "CryptUnprotectData failed", win32 = werr, len = raw.Length });
                                else blobs.Add(new { ok = true, b64 = Convert.ToBase64String(plain) });
                            }
                            catch (Exception ex) { blobs.Add(new { ok = false, error = ex.Message }); }
                        }
                    }
                    return new { results = blobs };
                }
            case "crypto_protect":
                {
                    // 保存 cookie jar 用：当前用户 DPAPI 加密，落盘也不怕被别的进程直接读走
                    var outs = new List<object>();
                    if (req.TryGetProperty("blobs", out var pb2) && pb2.ValueKind == JsonValueKind.Array)
                    {
                        foreach (var it in pb2.EnumerateArray())
                        {
                            string b64 = it.ValueKind == JsonValueKind.String ? it.GetString() : null;
                            if (string.IsNullOrEmpty(b64)) { outs.Add(new { ok = false, error = "empty" }); continue; }
                            try
                            {
                                byte[] raw = Convert.FromBase64String(b64);
                                byte[] enc = Dpapi.Protect(raw, out int werr);
                                if (enc == null) outs.Add(new { ok = false, error = "CryptProtectData failed", win32 = werr });
                                else outs.Add(new { ok = true, b64 = Convert.ToBase64String(enc) });
                            }
                            catch (Exception ex) { outs.Add(new { ok = false, error = ex.Message }); }
                        }
                    }
                    return new { results = outs };
                }
            case "screen_bounds": return new { x = 0, y = 0, w = Gdi.ScreenW(), h = Gdi.ScreenH() };
            case "windows": return new { windows = Win.ListWindows() };
            case "window_capture":
                {
                    long hwndL = req.TryGetProperty("hwnd", out var pwh) ? pwh.GetInt64() : 0;
                    string tp = req.TryGetProperty("title", out var pwt) ? (pwt.GetString() ?? "") : "";
                    int maxW = req.TryGetProperty("maxW", out var pmw) ? pmw.GetInt32() : 1260;
                    IntPtr hw = hwndL > 0 ? new IntPtr(hwndL) : (tp.Length > 0 ? new IntPtr(Win.FindWindowByTitle(tp)) : IntPtr.Zero);
                    if (hw == IntPtr.Zero) return new { ok = false, error = "找不到窗口" };

                    var sbT = new System.Text.StringBuilder(512); Win.GetWindowText(hw, sbT, 512);
                    bool wasMin = Win.IsIconic(hw);
                    // 最小化窗口 PrintWindow 拿不到画面：先"显示但不激活"，抓完再最小化回去
                    if (wasMin) { Win.ShowWindow(hw, 4 /*SW_SHOWNOACTIVATE*/); Thread.Sleep(160); }

                    var (buf, w, hh, okg) = Gdi.PrintWindowCapture(hw);
                    if (wasMin) { Win.ShowWindow(hw, 6 /*SW_MINIMIZE*/); }

                    if (!okg || buf == null) return new { ok = false, error = "PrintWindow 失败（该窗口可能禁止捕获）", title = sbT.ToString() };

                    // 全黑检测：最小化的 DWM 窗口或受保护内容会返回全黑
                    int sum = 0;
                    for (int i = 0; i < buf.Length; i += 4 * 97) sum += buf[i];
                    bool blank = sum / Math.Max(1, (buf.Length / (4 * 97))) < 3;

                    int tw = Math.Min(w, maxW);
                    int th = Math.Max(1, (int)Math.Round(hh * (double)tw / w));
                    byte[] use = buf;
                    if (tw < w) use = Gdi.ScaleBuffer(buf, w, hh, tw, th);
                    string tmp = Path.Combine(Path.GetTempPath(), "sa-win-" + Guid.NewGuid().ToString("N") + ".jpg");
                    var jpg = GdiPlus.EncodeJpeg(use, tw, th, tmp);
                    return new
                    {
                        ok = true, title = sbT.ToString(), hwnd = (long)hw.ToInt64(),
                        w = tw, h = th, srcW = w, srcH = hh,
                        wasMinimized = wasMin, blank,
                        blankHint = blank ? "抓到全黑：窗口最小化或属于受保护内容，先恢复窗口再抓" : null,
                        jpegB64 = Convert.ToBase64String(jpg), bytes = jpg.Length,
                    };
                }
            case "window_rect":
                {
                    long hwndL = req.TryGetProperty("hwnd", out var phw) ? phw.GetInt64() : 0;
                    string titlePart = req.TryGetProperty("title", out var ptt2) ? (ptt2.GetString() ?? "") : "";
                    IntPtr hw = hwndL > 0 ? new IntPtr(hwndL) : IntPtr.Zero;
                    if (hw == IntPtr.Zero)
                    {
                        if (titlePart.Length == 0) return new { ok = false, error = "需要 hwnd 或 title" };
                        hw = new IntPtr(Win.FindWindowByTitle(titlePart));
                        if (hw == IntPtr.Zero) return new { ok = false, error = "找不到标题包含「" + titlePart + "」的窗口" };
                    }
                    bool minimized = Win.IsIconic(hw);
                    var cr = Win.ClientRect(hw);
                    Win.GetWindowRect(hw, out var wr);
                    var sbT = new System.Text.StringBuilder(512); Win.GetWindowText(hw, sbT, 512);
                    if (cr == null)
                        return new { ok = false, hwnd = (long)hw.ToInt64(), title = sbT.ToString(), minimized,
                                     error = minimized ? "窗口已最小化，没有可见客户区" : "取不到客户区矩形" };
                    var c = cr.Value;
                    return new
                    {
                        ok = true, hwnd = (long)hw.ToInt64(), title = sbT.ToString(), minimized,
                        client = new { x = c.x, y = c.y, w = c.w, h = c.h },
                        window = new { x = wr.L, y = wr.T, w = wr.R - wr.L, h = wr.B - wr.T },
                    };
                }
            case "say":
                {
                    string text = req.TryGetProperty("text", out var ptx) ? (ptx.GetString() ?? "") : "";
                    if (text.Trim().Length == 0) return new { ok = false, error = "text 为空" };
                    bool speak = !(req.TryGetProperty("speak", out var psk) && psk.GetBoolean() == false);
                    int ms = Math.Clamp(req.TryGetProperty("ms", out var pms3) ? pms3.GetInt32() : 5000, 800, 60000);
                    int rate = req.TryGetProperty("rate", out var prt) ? prt.GetInt32() : 0;
                    Overlay.Say(text, ms);
                    var (ok2, err2) = (true, (string)null);
                    if (speak) (ok2, err2) = Tts.Speak(text, rate);
                    return new
                    {
                        ok = true,
                        imageOpen = Overlay.IsOpen,
                        sayOpen = SayWindow.IsOpen,
                        sayVisible = SayWindow.VisibleNow,
                        sayRealBounds = SayWindow.Bounds,
                        sayError = SayWindow.LastError,
                        sayTarget = SayWindow.LastTarget,
                        sayBounds = SayWindow.Bounds,
                        anchor = Overlay.CurrentBounds(),
                        spoke = speak, spokeOk = ok2, spokeError = err2, ms,
                    };
                }
            case "speech_voices": return new { voices = Tts.Voices() };
            case "audio_level":
                {
                    int ms = Math.Clamp(req.TryGetProperty("ms", out var pms2) ? pms2.GetInt32() : 600, 80, 5000);
                    string src = req.TryGetProperty("source", out var psrc) ? (psrc.GetString() ?? "device") : "device";
                    object Pack(AudioCapture.Level lv) => new
                    {
                        source = lv.Source,
                        ok = lv.Ok, error = lv.Error,
                        deviceName = lv.DeviceName,
                        rms = Math.Round(lv.Rms, 4), peak = Math.Round(lv.Peak, 4),
                        db = Math.Round(lv.Db, 1), zcr = Math.Round(lv.Zcr, 4),
                        silent = lv.Silent, voice = lv.SoundsLikeVoice,
                        samples = lv.Samples, channels = lv.Channels, sampleRate = lv.SampleRate,
                    };
                    if (src == "both")
                    {
                        // 两路是不同设备，并行采集互不干扰
                        AudioCapture.Level dev = null, mic = null;
                        var t1 = System.Threading.Tasks.Task.Run(() => dev = AudioCapture.Measure(ms, true));
                        var t2 = System.Threading.Tasks.Task.Run(() => mic = AudioCapture.Measure(ms, false));
                        System.Threading.Tasks.Task.WaitAll(t1, t2);
                        bool devAudible = dev != null && dev.Ok && !dev.Silent;
                        bool micAudible = mic != null && mic.Ok && !mic.Silent;
                        string verdict = !devAudible && !micAudible ? "两路都安静"
                            : devAudible && micAudible ? "设备在放，麦克风也收到声音"
                            : devAudible ? "只有设备在放（对面/视频的声音）"
                            : "只有麦克风有声音（你这边在说话）";
                        return new { mode = "both", verdict, device = Pack(dev), mic = Pack(mic) };
                    }
                    var lv = AudioCapture.Measure(ms, src != "mic");
                    return Pack(lv);
                }
            case "idle": return new { idleMs = Win.IdleMs() };

            case "screenshot":
                {
                    // 区域截图（支持 x/y/w/h 子区域 + 自定义 scale 拉近 2x；默认全屏且 maxW 限制）
                    int vx = Gdi.GetSystemMetrics(76), vy = Gdi.GetSystemMetrics(77);
                    int vw = Gdi.GetSystemMetrics(78), vh = Gdi.GetSystemMetrics(79);
                    int minX = Math.Min(0, vx), minY = Math.Min(0, vy);
                    int sw = vw, sh = vh;
                    int x = req.TryGetProperty("x", out var px) ? px.GetInt32() : vx;
                    int y = req.TryGetProperty("y", out var py) ? py.GetInt32() : vy;
                    int w = req.TryGetProperty("w", out var pw) ? pw.GetInt32() : vw;
                    int h = req.TryGetProperty("h", out var ph) ? ph.GetInt32() : vh;
                    int maxW = req.TryGetProperty("maxW", out var mw) ? mw.GetInt32() : 0;
                    double userScale = req.TryGetProperty("scale", out var ps) ? ps.GetDouble() : 0;
                    double scale = userScale > 0 ? userScale : (maxW > 0 && w > maxW ? (double)maxW / w : 1.0);
                    if (w <= 0) w = 1;
                    if (h <= 0) h = 1;
                    var (buf, bw, bh) = Gdi.CaptureScaledOwn(x, y, w, h, scale);
                    string tmpDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Temp");
                    Directory.CreateDirectory(tmpDir);
                    string tmp = Path.Combine(tmpDir, "sa-" + Guid.NewGuid().ToString("N") + ".jpg");
                    var jpg = GdiPlus.EncodeJpeg(buf, bw, bh, tmp);
                    return new { w, h, bw, bh, rect = new { x, y, w, h }, jpegB64 = Convert.ToBase64String(jpg), bytes = jpg.Length };
                }

            case "calibrate":
                {
                    // 自动找"变化最优"的采样间隔：屏幕合成有更新粒度，抓太快只是重复读旧内容。
                    // 做法：每个候选间隔采 N 帧算 score，用「平均分 × 变化率」作为有效度，取最高。
                    int vx = Gdi.GetSystemMetrics(76), vy = Gdi.GetSystemMetrics(77);
                    int vw = Gdi.GetSystemMetrics(78), vhh = Gdi.GetSystemMetrics(79);
                    int cx = req.TryGetProperty("x", out var pcx) ? pcx.GetInt32() : vx;
                    int cy = req.TryGetProperty("y", out var pcy) ? pcy.GetInt32() : vy;
                    int cw = req.TryGetProperty("w", out var pcw) ? pcw.GetInt32() : vw;
                    int chh = req.TryGetProperty("h", out var pch) ? pch.GetInt32() : vhh;
                    int per = Math.Clamp(req.TryGetProperty("frames", out var pcf) ? pcf.GetInt32() : 4, 2, 10);
                    int[] cand = { 120, 250, 500, 900, 1500, 2500 };
                    int maxCand = Math.Clamp(req.TryGetProperty("candidates", out var pcc) ? pcc.GetInt32() : 6, 2, 6);
                    double scale = cw > 900 ? 900.0 / cw : 1.0;

                    var rows = new List<object>();
                    int bestIv = 900; double bestEff = -1;
                    int fastIv = 0;   // 变化率够用的最小间隔（响应优先）
                    int fastRate = 0;
                    var sw2 = System.Diagnostics.Stopwatch.StartNew();
                    for (int ci = 0; ci < maxCand; ci++)
                    {
                        int iv = cand[ci];
                        var scorer = new Cuts.Scorer();
                        double sum = 0; int scored = 0, changes = 0; double maxS = 0;
                        for (int i = 0; i < per; i++)
                        {
                            var (b, bw, bh) = Gdi.CaptureScaled(cx, cy, cw, chh, scale);
                            var (sc, mc) = scorer.Push(b, bw, bh);
                            if (sc >= 0) { sum += sc; scored++; if (sc >= 6) changes++; if (sc > maxS) maxS = sc; }
                            if (i < per - 1) Thread.Sleep(iv);
                        }
                        double avg = scored > 0 ? sum / scored : 0;
                        double rate = scored > 0 ? (double)changes / scored : 0;
                        // 有效度：既要持续有变化（rate），又要有足够幅度（avg）；两者相乘，任一为 0 则无效
                        double eff = avg * rate;
                        rows.Add(new
                        {
                            intervalMs = iv, avgScore = Math.Round(avg, 2), maxScore = Math.Round(maxS, 2),
                            changeRate = Math.Round(rate, 2), effective = Math.Round(eff, 2),
                        });
                        if (eff > bestEff) { bestEff = eff; bestIv = iv; }
                        // 响应优先：变化率 ≥0.34 就算"抓得住"，取其中最小的间隔（跟手且有效）
                        if (rate >= 0.34 && fastIv == 0) { fastIv = iv; fastRate = (int)Math.Round(rate * 100); }
                    }
                    // 注意：间隔与变化率不是单调关系——实测 900ms 变化率 0 而 500ms 有 0.33
                    // （内容节拍不均匀，某些间隔正好踩在同一姿态）。所以要么响应优先取最小有效间隔，
                    // 要么退回有效度最高。单次标定有噪声，要稳就多跑几轮取众数。
                    return new
                    {
                        bestIntervalMs = fastIv > 0 ? fastIv : bestIv,
                        bestEffective = Math.Round(bestEff, 2),
                        responsiveIntervalMs = fastIv > 0 ? fastIv : 0,
                        responsiveRate = fastRate / 100.0,
                        maxEffectiveIntervalMs = bestIv,
                        rect = new { x = cx, y = cy, w = cw, h = chh },
                        framesPerCandidate = per,
                        elapsedMs = sw2.ElapsedMilliseconds,
                        candidates = rows,
                        hint = bestEff <= 0
                            ? "所有候选间隔都没测到变化：目标区域可能静止，或被别的窗口盖住（先用 saperm_view 确认抓到的内容）"
                            : "推荐用 bestIntervalMs；effective=平均分×变化率，0 表示该间隔下根本抓不到变化",
                    };
                }
            case "sheet":
                {
                    // 多帧拼图：**按画面变化量选帧**，不是等间隔硬抓。
                    // 判据两条（缺一不可）：
                    //   切点 = 分够大 且 是尖峰 且 运动补偿后确实变了 且 距上一刀够久
                    //   积分 = 分不高但一直在动，攒够量才留（一镜到底没有尖峰，只能靠这个）
                    // 静止画面天然只出一张 —— 这就是"静止几乎不花钱"的来源。
                    int frames = Math.Clamp(req.TryGetProperty("frames", out var pf) ? pf.GetInt32() : 4, 1, 12);
                    int maxW = req.TryGetProperty("maxW", out var pmw) ? pmw.GetInt32() : 1260;
                    int intervalMs = Math.Clamp(req.TryGetProperty("intervalMs", out var pim) ? pim.GetInt32() : 120, 40, 5000);
                    int gap = Math.Clamp(req.TryGetProperty("gap", out var pg) ? pg.GetInt32() : 2, 0, 12);
                    bool pick = !(req.TryGetProperty("select", out var psel) && psel.GetBoolean() == false);
                    int budgetMs = Math.Clamp(req.TryGetProperty("maxMs", out var pms) ? pms.GetInt32() : Math.Max(1200, frames * intervalMs * 3), 300, 20000);

                    int vx2 = Gdi.GetSystemMetrics(76), vy2 = Gdi.GetSystemMetrics(77);
                    int vw2 = Gdi.GetSystemMetrics(78), vh2 = Gdi.GetSystemMetrics(79);
                    int sx = req.TryGetProperty("x", out var psx) ? psx.GetInt32() : vx2;
                    int sy = req.TryGetProperty("y", out var psy) ? psy.GetInt32() : vy2;
                    int sw2 = req.TryGetProperty("w", out var psw) ? psw.GetInt32() : vw2;
                    int sh2 = req.TryGetProperty("h", out var psh) ? psh.GetInt32() : vh2;
                    if (sw2 <= 0) sw2 = 1;
                    if (sh2 <= 0) sh2 = 1;

                    // 先按目标帧数算格子尺寸（用最大帧数定格子，实际帧少时格子不会被撑大）
                    int cols = frames <= 1 ? 1 : frames == 2 ? 2 : frames <= 4 ? 2 : frames <= 6 ? 3 : 4;
                    // 手机适配：竖屏画面（9:16）按横屏排法会把画布撑成好几千像素高，字反而更糊。
                    // 改成一行并肩铺开 —— 总高就是单格高度，对比也更直观。
                    bool portrait = (double)sh2 / sw2 > 1.2;
                    if (portrait && frames >= 3) cols = frames;
                    int rowsMax = (int)Math.Ceiling((double)frames / cols);
                    int cellW = Math.Max(1, (maxW - gap * (cols - 1)) / cols);
                    int cellH = Math.Max(1, (int)Math.Round(cellW * (double)sh2 / sw2));
                    // 兜底：总高超过 maxH 就缩格子（竖屏极端比例保护）
                    int maxH = Math.Clamp(req.TryGetProperty("maxH", out var pmh2) ? pmh2.GetInt32() : 1600, 200, 4000);
                    if (cellH * rowsMax > maxH)
                    {
                        cellH = Math.Max(1, maxH / rowsMax);
                        cellW = Math.Max(1, (int)Math.Round(cellH * (double)sw2 / sh2));
                    }
                    double fscale = (double)cellW / sw2;
                    // 打分必须比格子更细：按 cellW 尺度抓会把视频里的角色动作平均掉
                    // （实测全屏 2560 抓 418 宽 → 视频动作 score 恒为 0；提到 900 宽后正常）
                    double pickScale = Math.Min(1.0, Math.Max(900.0, cellW) / sw2);

                    var picked = new List<(byte[] buf, int w, int h, int at, double score)>();
                    var swatch = System.Diagnostics.Stopwatch.StartNew();
                    var scorer = new Cuts.Scorer();

                    if (pick)
                    {
                        // 积分门槛：4 分 × fps × 3 秒
                        double fps = 1000.0 / intervalMs;
                        double need = 4.0 * fps * 3.0;
                        double accum = 0, prevScore = -1, lastCutAt = -999;
                        long deadline = budgetMs;
                        while (picked.Count < frames && swatch.ElapsedMilliseconds < deadline)
                        {
                            long tStart = swatch.ElapsedMilliseconds;
                            var (fb, fw, fh) = Gdi.CaptureScaled(sx, sy, sw2, sh2, pickScale);
                            var (score, mc) = scorer.Push(fb, fw, fh);
                            double t = swatch.ElapsedMilliseconds / 1000.0;

                            if (score < 0)   // 首帧必留
                            {
                                picked.Add((Gdi.ScaleBuffer(fb, fw, fh, cellW, cellH), cellW, cellH, (int)swatch.ElapsedMilliseconds, 0));
                            }
                            else
                            {
                                bool isCut = score >= 12 && score > 2.5 * Math.Max(1.0, prevScore)
                                             && mc >= 20 && (t - lastCutAt) >= 0.4;
                                accum += Math.Max(0, score);
                                bool isBurst = accum >= need;
                                if (isCut || isBurst)
                                {
                                    picked.Add((Gdi.ScaleBuffer(fb, fw, fh, cellW, cellH), cellW, cellH, (int)swatch.ElapsedMilliseconds, Math.Round(score, 1)));
                                    if (isCut) lastCutAt = t;
                                    accum = 0;
                                }
                                prevScore = score;
                            }
                            int remain = intervalMs - (int)(swatch.ElapsedMilliseconds - tStart);
                            if (remain > 0) Thread.Sleep(remain);
                        }
                        // 静止兜底：一张都没攒到（或只有首帧）也返回，标记 static
                    }
                    else
                    {
                        for (int i = 0; i < frames; i++)
                        {
                            long tStart = swatch.ElapsedMilliseconds;
                            var (fb, fw, fh) = Gdi.CaptureScaled(sx, sy, sw2, sh2, fscale);
                            scorer.Push(fb, fw, fh);
                            picked.Add((fb, fw, fh, (int)swatch.ElapsedMilliseconds, 0));
                            int remain = intervalMs - (int)(swatch.ElapsedMilliseconds - tStart);
                            if (remain > 0) Thread.Sleep(remain);
                        }
                    }

                    int n = Math.Max(1, picked.Count);
                    // 实际帧数决定行数（静止时可能只有 1 张）
                    int useCols = Math.Min(cols, n);
                    int useRows = (int)Math.Ceiling((double)n / useCols);
                    int canvasW = cellW * useCols + gap * (useCols - 1);
                    int canvasH = cellH * useRows + gap * (useRows - 1);
                    byte[] canvas = new byte[canvasW * canvasH * 4];
                    for (int i = 0; i < canvas.Length; i += 4) { canvas[i] = 40; canvas[i + 1] = 40; canvas[i + 2] = 40; canvas[i + 3] = 255; }

                    var stamps = new List<object>();
                    for (int i = 0; i < n; i++)
                    {
                        int col = i % useCols, row = i / useCols;
                        int ox = col * (cellW + gap), oy = row * (cellH + gap);
                        var (fb, fw, fh, atMs, sc) = picked[i];
                        int copyW = Math.Min(fw, cellW), copyH = Math.Min(fh, cellH);
                        for (int ry = 0; ry < copyH; ry++)
                        {
                            int srcOff = ry * fw * 4;
                            int dstOff = ((oy + ry) * canvasW + ox) * 4;
                            Buffer.BlockCopy(fb, srcOff, canvas, dstOff, copyW * 4);
                        }
                        DrawIndex(canvas, canvasW, canvasH, ox + 6, oy + 6, i + 1, 2);
                        stamps.Add(new { i, row, col, atMs, score = sc });
                    }

                    string tmpDir2 = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Temp");
                    Directory.CreateDirectory(tmpDir2);
                    string tmp2 = Path.Combine(tmpDir2, "sa-sheet-" + Guid.NewGuid().ToString("N") + ".jpg");
                    var jpg2 = GdiPlus.EncodeJpeg(canvas, canvasW, canvasH, tmp2);
                    return new
                    {
                        frames = n, requested = frames, cols = useCols, rows = useRows,
                        cellW, cellH, canvasW, canvasH, gap,
                        selected = pick, elapsedMs = swatch.ElapsedMilliseconds,
                        isStatic = pick && n <= 1,
                        rect = new { x = sx, y = sy, w = sw2, h = sh2 },
                        cells = stamps,
                        jpegB64 = Convert.ToBase64String(jpg2),
                        bytes = jpg2.Length,
                    };
                }

            case "ocr":
                {
                    int sw = Gdi.ScreenW(), sh = Gdi.ScreenH();
                    int x = req.TryGetProperty("x", out var px) ? px.GetInt32() : 0;
                    int y = req.TryGetProperty("y", out var py) ? py.GetInt32() : 0;
                    int w = req.TryGetProperty("w", out var pw) ? pw.GetInt32() : sw - x;
                    int h = req.TryGetProperty("h", out var ph) ? ph.GetInt32() : sh - y;
                    double scale = req.TryGetProperty("scale", out var ps) ? ps.GetDouble() : 1.0;
                    var (buf, bw, bh) = Gdi.CaptureOwn(x, y, w, h);
                    var res = Ocr.Run(buf, bw, bh, scale);
                    var d = new Dictionary<string, object>(res) { { "rect", new { x, y, w, h } } };
                    return d;
                }

            case "uia_invoke":
                {
                    // 后台点击：不移动鼠标、不抢焦点（Chromium 的 UIA 会把页面元素暴露成 ListItem/Button 等）
                    long hw = req.TryGetProperty("hwnd", out var pw) ? pw.GetInt64() : 0;
                    string nm = req.TryGetProperty("name", out var pn) ? (pn.GetString() ?? "") : "";
                    string rl = req.TryGetProperty("role", out var pr) ? (pr.GetString() ?? "") : "";
                    int ix = req.TryGetProperty("index", out var pi) ? pi.GetInt32() : 0;
                    bool ct = req.TryGetProperty("contains", out var pc) && pc.ValueKind == JsonValueKind.True;
                    return Uia.Invoke(hw == 0 ? Win.GetForegroundWindow() : new IntPtr(hw), nm, rl, ix, ct);
                }
            case "uia":
                {
                    long hwnd = req.TryGetProperty("hwnd", out var phw) ? phw.GetInt64() : 0;
                    int ttl = req.TryGetProperty("ttlMs", out var pttl) ? pttl.GetInt32() : 700;
                    // 缓存：连续操作同一个窗口时，UIA 全树 DFS 要 2~3s（每节点一次跨进程 COM），
                    // 而这几百毫秒内界面几乎不会变。命中缓存后 locate/act 从 3s 降到几十 ms。
                    lock (UiaCacheLock)
                    {
                        if (ttl > 0 && UiaCache.TryGetValue(hwnd, out var hit)
                            && Environment.TickCount64 - hit.at < ttl)
                            return new { items = hit.items, cached = true };
                    }
                    var items = Uia.Run(hwnd);
                    lock (UiaCacheLock)
                    {
                        UiaCache[hwnd] = (Environment.TickCount64, items);
                        if (UiaCache.Count > 24) UiaCache.Clear();   // 防泄漏
                    }
                    return new { items, cached = false };
                }
            case "ocr_file":
                {
                    string path = req.GetProperty("path").GetString();
                    double scale = req.TryGetProperty("scale", out var psf) ? psf.GetDouble() : 1.0;
                    int maxBoxes = req.TryGetProperty("maxBoxes", out var pmb) ? pmb.GetInt32() : 0;
                    return ImageFile.Ocr(path, scale, maxBoxes);
                }

            case "image_embed":
                {
                    // 图片文件 -> 缩放后的 JPEG base64（给 VLM / 识图入口用）。
                    // 走 helper 解码而不是让调用方直接 base64 原图：4K PNG 原图 ~8MB，
                    // 塞进请求体只是浪费带宽，模型反正要缩到 ~1024。
                    string embPath = req.GetProperty("path").GetString();
                    if (string.IsNullOrWhiteSpace(embPath) || !System.IO.File.Exists(embPath))
                        return new { ok = false, error = "file not found: " + embPath };
                    int embMaxW = req.TryGetProperty("maxW", out var pmwe) ? pmwe.GetInt32() : 1260;
                    var (embBuf, embW, embH0) = ImageFile.Load(embPath);
                    int embW2 = (embMaxW > 0 && embMaxW < embW) ? embMaxW : embW;
                    int embH2 = Math.Max(1, (int)Math.Round(embH0 * (double)embW2 / embW));
                    byte[] embUse = embW2 < embW ? Gdi.ScaleBuffer(embBuf, embW, embH0, embW2, embH2) : embBuf;
                    string embTmp = Path.Combine(Path.GetTempPath(), "sa-img-" + Guid.NewGuid().ToString("N") + ".jpg");
                    var embJpg = GdiPlus.EncodeJpeg(embUse, embW2, embH2, embTmp);
                    return new
                    {
                        ok = true, path = embPath,
                        w = embW2, h = embH2, srcW = embW, srcH = embH0,
                        jpegB64 = Convert.ToBase64String(embJpg), bytes = embJpg.Length,
                    };
                }
            case "click":
                {
                    GuardInject();
                    int x = req.GetProperty("x").GetInt32(), y = req.GetProperty("y").GetInt32();
                    string button = req.TryGetProperty("button", out var b) ? b.GetString() : "left";
                    int sw = Gdi.ScreenW(), sh = Gdi.ScreenH();
                    int px = Math.Max(0, Math.Min(sw - 96, x - 48)), py = Math.Max(0, Math.Min(sh - 64, y - 32));
                    // Capture 返回的是共享 _capBuf，不 Clone 的话 before/after 是同一块内存，
                    // diff 恒 0 → verified 永远 false。
                    var (beforeShared, pw, ph) = Gdi.Capture(px, py, 96, 64);
                    var beforeBuf = (byte[])beforeShared.Clone();
                    Win.SetCursorPos(x, y);
                    uint down = button == "right" ? 0x0008u : button == "middle" ? 0x0020u : 0x0002u;
                    uint up = button == "right" ? 0x0010u : button == "middle" ? 0x0040u : 0x0004u;
                    int holdMs = req.TryGetProperty("holdMs", out var phm) ? phm.GetInt32() : 0;
                    var swc = System.Diagnostics.Stopwatch.StartNew();
                    Win.MouseButton(down, up, 1, holdMs);
                    long clickMs = swc.ElapsedMilliseconds;
                    Thread.Sleep(90);
                    var (afterBuf, _, _) = Gdi.Capture(px, py, 96, 64);
                    int diffPixels = 0, totalPixels = Math.Max(1, pw * ph);
                    for (int i = 0; i + 3 < beforeBuf.Length && i + 3 < afterBuf.Length; i += 4)
                    {
                        if (Math.Abs(beforeBuf[i] - afterBuf[i]) > 16 ||
                            Math.Abs(beforeBuf[i + 1] - afterBuf[i + 1]) > 16 ||
                            Math.Abs(beforeBuf[i + 2] - afterBuf[i + 2]) > 16)
                            diffPixels++;
                    }
                    double diffRatio = (double)diffPixels / totalPixels;
                    return new { done = true, x, y, holdMs = holdMs > 0 ? holdMs : 25, clickMs, verified = diffRatio >= 0.005, diffRatio = Math.Round(diffRatio, 4) };
                }
            case "press":
                {
                    // 长按：target=mouse（默认）或 key。按下 → 保持 holdMs → 抬起。
                    GuardInject();
                    string target = req.TryGetProperty("target", out var ptg) ? ptg.GetString() : "mouse";
                    int hold = req.TryGetProperty("holdMs", out var ph) ? ph.GetInt32() : 500;
                    hold = Math.Clamp(hold, 10, 10000);
                    var swp = System.Diagnostics.Stopwatch.StartNew();
                    if (target == "key")
                    {
                        string kname = req.GetProperty("key").GetString();
                        ushort vk = Win.VkOf(kname);
                        Win.KeyDown(vk);
                        Thread.Sleep(hold);
                        Win.KeyUp(vk);
                        swp.Stop();
                        return new { done = true, target, key = kname, holdMs = hold, elapsedMs = swp.ElapsedMilliseconds };
                    }
                    int mx = req.GetProperty("x").GetInt32(), my = req.GetProperty("y").GetInt32();
                    string btn = req.TryGetProperty("button", out var pb) ? pb.GetString() : "left";
                    int sw2 = Gdi.ScreenW(), sh2 = Gdi.ScreenH();
                    mx = Math.Max(0, Math.Min(sw2 - 1, mx)); my = Math.Max(0, Math.Min(sh2 - 1, my));
                    Win.SetCursorPos(mx, my);
                    Thread.Sleep(30);
                    uint mdown = btn == "right" ? 0x0008u : btn == "middle" ? 0x0020u : 0x0002u;
                    uint mup = btn == "right" ? 0x0010u : btn == "middle" ? 0x0040u : 0x0004u;
                    Win.MouseDown(mdown);
                    Thread.Sleep(hold);
                    Win.MouseUp(mup);
                    swp.Stop();
                    return new { done = true, target = "mouse", x = mx, y = my, button = btn, holdMs = hold, elapsedMs = swp.ElapsedMilliseconds };
                }
            case "doubleclick":
                {
                    GuardInject();
                    int x = req.GetProperty("x").GetInt32(), y = req.GetProperty("y").GetInt32();
                    Win.SetCursorPos(x, y);
                    Win.MouseButton(0x0002, 0x0004, 2);
                    return new { done = true };
                }
            case "move":
                {
                    GuardInject();
                    Win.MouseMove(req.GetProperty("x").GetInt32(), req.GetProperty("y").GetInt32());
                    return new { done = true };
                }
            case "drag_safe":
                {
                    // 原子拖拽：把"确保窗口就绪 → 校验起点归属 → 拖 → 校验结果"放在一次命令里。
                    // 为什么必须原子：拆成多次调用时，中间任何一次焦点切换/最小化都会让后续步骤
                    // 静默落到别的窗口上（实战踩过：画图被最小化，整组拖拽落在 DSH，done 一直是 true）。
                    GuardInject();
                    long hwndS = req.TryGetProperty("hwnd", out var phs) ? phs.GetInt64() : 0;
                    int sx1 = req.GetProperty("x1").GetInt32(), sy1 = req.GetProperty("y1").GetInt32();
                    int sx2 = req.GetProperty("x2").GetInt32(), sy2 = req.GetProperty("y2").GetInt32();
                    bool hidS = req.TryGetProperty("hid", out var phid2) && phid2.ValueKind == JsonValueKind.True;
                    int durS = req.TryGetProperty("durationMs", out var dms) ? dms.GetInt32() : 400;
                    var steps2 = Math.Max(1, durS / 10);
                    var report = new List<string>();
                    IntPtr target = hwndS > 0 ? new IntPtr(hwndS) : IntPtr.Zero;
                    bool wasTopmost = false;

                    try
                    {
                        if (target != IntPtr.Zero)
                        {
                            if (Win.IsIconic(target)) { Win.ShowWindow(target, 9 /*SW_RESTORE*/); Thread.Sleep(400); report.Add("restored"); }
                            Win.SetForegroundWindow(target); Thread.Sleep(200);
                            Win.SetWindowPos(target, Win.HWND_TOPMOST, 0, 0, 0, 0, Win.SWP_NOMOVE | Win.SWP_NOSIZE | Win.SWP_SHOWWINDOW);
                            wasTopmost = true; report.Add("topmost");
                            Thread.Sleep(150);
                        }

                        // 校验起点归属
                        var hAt = Win.WindowFromPointDeep(sx1, sy1);
                        var titleAt = "";
                        if (hAt != IntPtr.Zero) { var sb = new StringBuilder(256); Win.GetWindowText(hAt, sb, 256); titleAt = sb.ToString(); }
                        if (target != IntPtr.Zero && hAt != target)
                        {
                            return new
                            {
                                done = false, reason = "wrong-window-at-start", report,
                                startWindow = new { hwnd = (long)hAt.ToInt64(), title = titleAt },
                                expectHwnd = hwndS,
                                error = $"起点落在『{titleAt}』而不是目标窗口（可能被遮挡/移走/最小化）",
                            };
                        }

                        var accel = hidS ? Win.GetMouseAccel() : null;
                        if (hidS && HidVirtual.Ready)
                        {
                            try
                            {
                                Win.SetMouseAccel(new[] { 0, 0, 0 });   // 关加速：相对位移才 1:1
                                Thread.Sleep(60);
                                Win.MouseMove(sx1, sy1); Thread.Sleep(50);
                                HidVirtual.SubmitMouse(0, 0, 1); Thread.Sleep(25);
                                Win.GetCursorPos(out var cur2);
                                for (int i = 1; i <= steps2; i++)
                                {
                                    int tx = sx1 + (sx2 - sx1) * i / steps2, ty = sy1 + (sy2 - sy1) * i / steps2;
                                    int dx = tx - cur2.X, dy = ty - cur2.Y;
                                    if (dx != 0 || dy != 0) HidVirtual.SubmitMouse(dx, dy, 1);
                                    Thread.Sleep(8);
                                    Win.GetCursorPos(out cur2);
                                }
                                Thread.Sleep(20);
                                HidVirtual.SubmitMouse(0, 0, 0);
                                report.Add("hid-drag");
                            }
                            finally { try { Win.SetMouseAccel(accel); } catch { } }
                        }
                        else
                        {
                            Win.MouseMove(sx1, sy1); Thread.Sleep(30);
                            Win.MouseDown(0x0002);
                            for (int i = 1; i <= steps2; i++)
                            {
                                Win.MouseMove(sx1 + (sx2 - sx1) * i / steps2, sy1 + (sy2 - sy1) * i / steps2);
                                Thread.Sleep(10);
                            }
                            Win.MouseUp(0x0004);
                            report.Add("sendinput-drag");
                        }

                        // 结果校验：拖完起点/终点还是目标窗口吗
                        var hEnd = Win.WindowFromPointDeep(sx2, sy2);
                        Thread.Sleep(120);
                        Win.GetCursorPos(out var curEnd);
                        return new
                        {
                            done = true, mode = hidS && HidVirtual.Ready ? "hid" : "sendinput",
                            report, steps = steps2,
                            endWindow = hEnd == target ? "target" : "OTHER",
                            cursor = new { x = curEnd.X, y = curEnd.Y },
                        };
                    }
                    finally
                    {
                        if (wasTopmost && target != IntPtr.Zero)
                        {
                            try { Win.SetWindowPos(target, Win.HWND_NOTOPMOST, 0, 0, 0, 0, Win.SWP_NOMOVE | Win.SWP_NOSIZE | Win.SWP_SHOWWINDOW); } catch { }
                        }
                    }
                }
            case "drag":
                {
                    GuardInject();
                    int x1 = req.GetProperty("x1").GetInt32(), y1 = req.GetProperty("y1").GetInt32();
                    int x2 = req.GetProperty("x2").GetInt32(), y2 = req.GetProperty("y2").GetInt32();
                    int dur = req.TryGetProperty("durationMs", out var dm) ? dm.GetInt32() : 300;
                    bool useHid = req.TryGetProperty("hid", out var phid) && phid.ValueKind == JsonValueKind.True;
                    int steps = Math.Max(1, dur / 10);

                    if (useHid && HidVirtual.Ready)
                    {
                        // HID 拖拽：相对位移会经过系统"指针加速"，轨迹不可控（实测 44×32 只画出 3×7）。
                        // 做法：临时关掉指针加速（三参数置 0 → 1:1 直线映射），画完还原。
                        var oldAccel = Win.GetMouseAccel();
                        try
                        {
                            Win.SetMouseAccel(new[] { 0, 0, 0 });
                            Thread.Sleep(50);
                            Win.MouseMove(x1, y1);           // 绝对定位到起点（保证起点精确）
                            Thread.Sleep(40);
                            HidVirtual.SubmitMouse(0, 0, 1); // HID 左键按下
                            Thread.Sleep(25);
                            Win.GetCursorPos(out var cur);
                            for (int i = 1; i <= steps; i++)
                            {
                                int tx = x1 + (x2 - x1) * i / steps;
                                int ty = y1 + (y2 - y1) * i / steps;
                                int dx = tx - cur.X, dy = ty - cur.Y;
                                if (dx != 0 || dy != 0) HidVirtual.SubmitMouse(dx, dy, 1);
                                Thread.Sleep(8);
                                Win.GetCursorPos(out cur);
                            }
                            Thread.Sleep(20);
                            HidVirtual.SubmitMouse(0, 0, 0); // HID 左键抬起
                            return new { done = true, mode = "hid", steps, accelRestored = true };
                        }
                        finally
                        {
                            try { Win.SetMouseAccel(oldAccel); } catch { }
                        }
                    }

                    // 关键：必须用 SendInput 绝对移动（MouseMove），不能用 SetCursorPos。
                    // SetCursorPos 只改光标位置、**不生成 WM_MOUSEMOVE**，画图/画板这类应用
                    // 收不到拖拽，结果就是"拖了但什么都没画出来"（2026-11-26 实测踩过）。
                    Win.MouseMove(x1, y1);
                    Thread.Sleep(30);
                    Win.MouseDown(0x0002); // 左键按下（按住拖拽）
                    for (int i = 1; i <= steps; i++)
                    {
                        int cx = x1 + (x2 - x1) * i / steps;
                        int cy = y1 + (y2 - y1) * i / steps;
                        Win.MouseMove(cx, cy);
                        Thread.Sleep(10);
                    }
                    Win.MouseUp(0x0004); // 左键释放
                    return new { done = true, mode = useHid ? "sendinput-fallback" : "sendinput" };
                }
            case "stroke_paths":
                {
                    // 多笔画：每条路径一次"按下→移动→抬起"。
                    // 单笔只能画一条连续曲线；位图骨架被交叉点切成多段时必须分开画，
                    // 否则会在段与段之间拉出跨图的直线（实测画成 X 形）。
                    GuardInject();
                    long hwndSP = req.TryGetProperty("hwnd", out var phsp) ? phsp.GetInt64() : 0;
                    var allPathsSP = new List<List<(int x, int y)>>();
                    foreach (var arr in req.GetProperty("paths").EnumerateArray())
                    {
                        var one = new List<(int x, int y)>();
                        foreach (var el in arr.EnumerateArray())
                            one.Add((el.GetProperty("x").GetInt32(), el.GetProperty("y").GetInt32()));
                        if (one.Count >= 2) allPathsSP.Add(one);
                    }
                    if (allPathsSP.Count == 0) return new { done = false, error = "no-paths" };
                    int gapSP = req.TryGetProperty("gapMs", out var pgsp) ? pgsp.GetInt32() : 4;
                    var tSP = hwndSP > 0 ? new IntPtr(hwndSP) : IntPtr.Zero;
                    bool topSP = false;
                    try
                    {
                        if (tSP != IntPtr.Zero)
                        {
                            if (Win.IsIconic(tSP)) { Win.ShowWindow(tSP, 9); Thread.Sleep(300); }
                            Win.SetForegroundWindow(tSP); Thread.Sleep(120);
                            Win.SetWindowPos(tSP, Win.HWND_TOPMOST, 0, 0, 0, 0, Win.SWP_NOMOVE | Win.SWP_NOSIZE | Win.SWP_SHOWWINDOW);
                            topSP = true; Thread.Sleep(120);
                            Win.RECT rSP; Win.GetWindowRect(tSP, out rSP);
                            var first = allPathsSP[0][0];
                            if (first.x < rSP.L || first.x >= rSP.R || first.y < rSP.T || first.y >= rSP.B)
                                return new { done = false, reason = "start-outside-window", first = new { first.x, first.y }, windowRect = new { x = rSP.L, y = rSP.T, w = rSP.R - rSP.L, h = rSP.B - rSP.T } };
                        }
                        int drawn = 0, totalPtsSP = 0;
                        foreach (var path in allPathsSP)
                        {
                            Win.MouseMove(path[0].x, path[0].y); Thread.Sleep(25);
                            Win.MouseDown(0x0002); Thread.Sleep(15);
                            foreach (var q in path.Skip(1)) { Win.MouseMove(q.x, q.y); Thread.Sleep(gapSP); }
                            Thread.Sleep(15);
                            Win.MouseUp(0x0004); Thread.Sleep(45);
                            drawn++; totalPtsSP += path.Count;
                        }
                        return new { done = true, strokes = drawn, points = totalPtsSP };
                    }
                    finally
                    {
                        if (topSP && tSP != IntPtr.Zero)
                        {
                            try { Win.SetWindowPos(tSP, Win.HWND_NOTOPMOST, 0, 0, 0, 0, Win.SWP_NOMOVE | Win.SWP_NOSIZE | Win.SWP_SHOWWINDOW); } catch { }
                        }
                    }
                }
            case "stroke":
                {
                    // 按点数组画一条连续轨迹（折线逼近曲线）。
                    // 为什么需要：画图的形状工具画不出 G 谱号这类曲线；铅笔工具要真实轨迹，
                    // 而 HID 相对位移受指针加速影响。这里用 SendInput 的绝对移动（精确、会生成
                    // mousemove）+ 鼠标按住，逐点逼近目标曲线。
                    GuardInject();
                    long hwndSt = req.TryGetProperty("hwnd", out var phs2) ? phs2.GetInt64() : 0;
                    var pts = new List<(int x, int y)>();
                    foreach (var el in req.GetProperty("points").EnumerateArray())
                    {
                        pts.Add((el.GetProperty("x").GetInt32(), el.GetProperty("y").GetInt32()));
                    }
                    if (pts.Count < 2) return new { done = false, error = "need-at-least-2-points", count = pts.Count };
                    int gapSt = req.TryGetProperty("gapMs", out var pgs) ? pgs.GetInt32() : 6;
                    var target2 = hwndSt > 0 ? new IntPtr(hwndSt) : IntPtr.Zero;
                    bool topSt = false;
                    try
                    {
                        if (target2 != IntPtr.Zero)
                        {
                            if (Win.IsIconic(target2)) { Win.ShowWindow(target2, 9); Thread.Sleep(350); }
                            Win.SetForegroundWindow(target2); Thread.Sleep(150);
                            Win.SetWindowPos(target2, Win.HWND_TOPMOST, 0, 0, 0, 0, Win.SWP_NOMOVE | Win.SWP_NOSIZE | Win.SWP_SHOWWINDOW);
                            topSt = true; Thread.Sleep(120);
                        }
                        // 起点归属校验：用**矩形包含**，不用 WindowFromPoint。
                        // WinUI 应用（Win11 画图）的画布是 DirectComposition 表面，
                        // WindowFromPoint 会穿透到桌面/下层窗口（实测恒为 "Program Manager"），
                        // 用它会误杀所有对 WinUI 的合法绘制。矩形包含对 Win32/WinUI 都成立。
                        if (target2 != IntPtr.Zero)
                        {
                            Win.RECT rwS; Win.GetWindowRect(target2, out rwS);
                            bool inRectS = pts[0].x >= rwS.L && pts[0].x < rwS.R && pts[0].y >= rwS.T && pts[0].y < rwS.B;
                            if (!inRectS)
                            {
                                var hAtS = Win.WindowFromPointDeep(pts[0].x, pts[0].y);
                                var sbO = new StringBuilder(256);
                                if (hAtS != IntPtr.Zero) Win.GetWindowText(hAtS, sbO, 256);
                                return new
                                {
                                    done = false,
                                    reason = "start-outside-window",
                                    startTitle = sbO.ToString(),
                                    windowRect = new { x = rwS.L, y = rwS.T, w = rwS.R - rwS.L, h = rwS.B - rwS.T },
                                    error = $"起点 ({pts[0].x},{pts[0].y}) 不在目标窗口矩形内",
                                };
                            }
                        }
                        Win.MouseMove(pts[0].x, pts[0].y); Thread.Sleep(35);
                        Win.MouseDown(0x0002);
                        Thread.Sleep(20);
                        foreach (var p in pts.Skip(1))
                        {
                            Win.MouseMove(p.x, p.y);
                            Thread.Sleep(gapSt);
                        }
                        Thread.Sleep(25);
                        Win.MouseUp(0x0004);
                        Win.GetCursorPos(out var endP);
                        return new { done = true, points = pts.Count, gapMs = gapSt, end = new { x = endP.X, y = endP.Y } };
                    }
                    finally
                    {
                        if (topSt && target2 != IntPtr.Zero)
                        {
                            try { Win.SetWindowPos(target2, Win.HWND_NOTOPMOST, 0, 0, 0, 0, Win.SWP_NOMOVE | Win.SWP_NOSIZE | Win.SWP_SHOWWINDOW); } catch { }
                        }
                    }
                }
            case "mouse_accel":
                {
                    // 指针加速开关。HID 拖拽会临时置 0（相对位移才 1:1），画完必须还原；
                    // 进程异常退出会留下"加速被关"的副作用（用户会觉得鼠标手感变了）。
                    // 这个命令用来查询/恢复正常值。
                    bool restore = !req.TryGetProperty("restore", out var prs) || prs.ValueKind != JsonValueKind.False;
                    var before = Win.GetMouseAccel();
                    if (restore)
                    {
                        Win.SetMouseAccel(new[] { 6, 10, 1 });   // Windows 默认：加速开、两阈值
                        Thread.Sleep(80);
                    }
                    var after = Win.GetMouseAccel();
                    return new { done = true, before, after, neutralized = after[0] == 0 && after[1] == 0 && after[2] == 0 };
                }
            case "trace_bitmap":
                {
                    // 从位图直接重建笔路：二值化 → Zhang-Suen 骨架化 → 路径追踪 → 降采样。
                    // 为什么必须有：靠"看缩略图 + 手工编点"画不出曲线（实测十几次全走形）。
                    // 观察和绘制必须用同一份数据，中间不能有主观理解。
                    // 输出点是**画布/窗口内坐标**，可直接喂给 stroke（同一坐标系）。
                    long hwTB = req.GetProperty("hwnd").GetInt64();
                    int tx = req.GetProperty("x").GetInt32();
                    int ty = req.GetProperty("y").GetInt32();
                    int tw = req.GetProperty("w").GetInt32();
                    int th = req.GetProperty("h").GetInt32();
                    int threshTB = req.TryGetProperty("threshold", out var ptt) ? ptt.GetInt32() : 128;
                    int strideTB = req.TryGetProperty("stride", out var pst2) ? Math.Max(1, pst2.GetInt32()) : 3;
                    var ihTB = new IntPtr(hwTB);
                    var (bbuf, bwTB, bhTB, okTB) = Gdi.PrintWindowCapture(ihTB);
                    if (!okTB) return new { ok = false, error = "capture-failed" };

                    int x0 = Math.Max(0, tx), y0 = Math.Max(0, ty);
                    int x1 = Math.Min(bwTB, tx + tw), y1 = Math.Min(bhTB, ty + th);
                    int cw = x1 - x0, ch = y1 - y0;
                    if (cw < 4 || ch < 4) return new { ok = false, error = "region-too-small" };

                    bool[,] bin = new bool[cw, ch];
                    int blackCount = 0;
                    for (int yy = 0; yy < ch; yy++)
                    {
                        for (int xx = 0; xx < cw; xx++)
                        {
                            int o = ((y0 + yy) * bwTB + (x0 + xx)) * 4;
                            int b2 = bbuf[o], g3 = bbuf[o + 1], r3 = bbuf[o + 2];
                            int lum = (r3 * 299 + g3 * 587 + b2 * 114) / 1000;
                            if (lum < threshTB) { bin[xx, yy] = true; blackCount++; }
                        }
                    }
                    if (blackCount == 0) return new { ok = false, error = "no-ink-in-region", region = new { x = x0, y = y0, w = cw, h = ch } };

                    Trace.Thin(bin, cw, ch);
                    // 骨架点数（用于覆盖率）
                    int skelCount = 0;
                    int ix0 = int.MaxValue, iy0 = int.MaxValue, ix1 = int.MinValue, iy1 = int.MinValue;
                    for (int yy = 0; yy < ch; yy++)
                        for (int xx = 0; xx < cw; xx++)
                        {
                            if (!bin[xx, yy]) continue;
                            skelCount++;
                            if (xx < ix0) ix0 = xx; if (xx > ix1) ix1 = xx;
                            if (yy < iy0) iy0 = yy; if (yy > iy1) iy1 = yy;
                        }
                    var allPaths = Trace.Paths(bin, cw, ch);
                    var ordered = allPaths.Count > 0 ? allPaths.OrderByDescending(p => p.Count).First() : new List<(int x, int y)>();

                    // ── 交叉验证：路径覆盖了多少骨架 / 路径 bbox 是否缩水 ──
                    // 这一步是为"数据出入"加的：扫描说墨迹到某个范围，骨架/路径可能只覆盖一部分，
                    // 不报出来调用方会以为识别成功了。
                    var warn = new List<string>();
                    int px0 = int.MaxValue, py0 = int.MaxValue, px1 = int.MinValue, py1 = int.MinValue;
                    // 用**全部路径**的 bbox（不是最长那条），否则会误报"覆盖不足"
                    foreach (var pathOne in allPaths)
                        foreach (var q in pathOne)
                        {
                            if (q.x < px0) px0 = q.x; if (q.x > px1) px1 = q.x;
                            if (q.y < py0) py0 = q.y; if (q.y > py1) py1 = q.y;
                        }
                    double coverPoints = skelCount > 0 ? (double)allPaths.Sum(p => p.Count) / skelCount : 0;
                    if (ordered.Count == 0) warn.Add("路径为空：骨架可能全是闭环或噪声");
                    else
                    {
                        int inkH = iy1 - iy0, pathH = py1 - py0;
                        int inkW = ix1 - ix0, pathW = px1 - px0;
                        if (inkH > 0 && pathH < inkH * 0.8) warn.Add($"路径高度只覆盖墨迹的 {pathH * 100 / inkH}%（墨迹 {inkH}px / 路径 {pathH}px）：骨架分叉未被追踪，底部或顶部会缺失");
                        if (inkW > 0 && pathW < inkW * 0.8) warn.Add($"路径宽度只覆盖墨迹的 {pathW * 100 / inkW}%：可能有多条不连通笔画");
                        if (coverPoints < 0.5) warn.Add($"路径点只占骨架的 {coverPoints * 100:0}%：分叉多，单条路径装不下，需要多路径模式");
                    }

                    var pts = new List<object>();
                    for (int i = 0; i < ordered.Count; i += strideTB)
                    {
                        int gx2 = x0 + ordered[i].x, gy2 = y0 + ordered[i].y;
                        pts.Add(new { x = gx2, y = gy2 });
                    }
                    if (ordered.Count > 0)
                    {
                        var lastP = ordered[ordered.Count - 1];
                        if (pts.Count == 0 || ((dynamic)pts[pts.Count - 1]).x != x0 + lastP.x || ((dynamic)pts[pts.Count - 1]).y != y0 + lastP.y)
                            pts.Add(new { x = x0 + lastP.x, y = y0 + lastP.y });
                    }

                    // 坐标层：窗口内 → 屏幕，并支持缩放/平移（把识别出的笔路摆到目标位置）。
                    // 识别（形状）和坐标（放哪、多大）分开：trace 只负责读形状，
                    // scale/offset 只负责摆位置。调用方不用自己算任何一个。
                    float scaleTB = req.TryGetProperty("scale", out var psc) ? (float)psc.GetDouble() : 1f;
                    if (scaleTB <= 0) scaleTB = 1f;
                    int offX = req.TryGetProperty("offsetX", out var pox) ? pox.GetInt32() : 0;
                    int offY = req.TryGetProperty("offsetY", out var poy) ? poy.GetInt32() : 0;
                    Win.RECT rwTB; Win.GetWindowRect(ihTB, out rwTB);
                    var screenPts = new List<object>();
                    // 以区域左上角为缩放基准，避免整体漂移
                    foreach (var pp in ordered)
                    {
                        double lx2 = (pp.x - (x0 - tx)) * scaleTB;
                        double ly2 = (pp.y - (y0 - ty)) * scaleTB;
                        screenPts.Add(new { x = (int)Math.Round(rwTB.L + tx + lx2) + offX, y = (int)Math.Round(rwTB.T + ty + ly2) + offY });
                    }

                    // 多路径：每条分支单独一笔，坐标同样换算到屏幕
                    var screenPaths = new List<object>();
                    foreach (var path in allPaths)
                    {
                        var one = new List<object>();
                        foreach (var pp in path)
                        {
                            double lx3 = (pp.x - (x0 - tx)) * scaleTB;
                            double ly3 = (pp.y - (y0 - ty)) * scaleTB;
                            one.Add(new { x = (int)Math.Round(rwTB.L + tx + lx3) + offX, y = (int)Math.Round(rwTB.T + ty + ly3) + offY });
                        }
                        if (one.Count >= 2) screenPaths.Add(one);
                    }
                    int totalPts = allPaths.Sum(p => p.Count);

                    return new
                    {
                        ok = true,
                        region = new { x = x0, y = y0, w = cw, h = ch },
                        inkPixels = blackCount,
                        skeletonPoints = skelCount,
                        pathPoints = ordered.Count,
                        pathCount = allPaths.Count,
                        totalPathPoints = totalPts,
                        coverage = Math.Round(skelCount > 0 ? (double)totalPts / skelCount : 0, 3),
                        inkBBox = new { x = x0 + ix0, y = y0 + iy0, w = ix1 - ix0, h = iy1 - iy0 },
                        pathBBox = ordered.Count > 0 ? (object)new { x = x0 + px0, y = y0 + py0, w = px1 - px0, h = py1 - py0 } : null,
                        warnings = warn,
                        points = screenPts,
                        paths = screenPaths,
                        window = new { x = rwTB.L, y = rwTB.T, w = bwTB, h = bhTB },
                        note = "points 已是屏幕坐标；warnings 非空说明识别不完整，别直接拿去画",
                    };
                }
            case "bitmap_scan":
                {
                    // 像素级观察：抓窗口自身内容（不受遮挡影响），对指定区域按行扫描黑色像素段。
                    // 为什么需要：靠看缩略图估结构画不准——同一行有几条线、每条的 x 范围，
                    // 只有扫描像素才知道。输出可直接用来重建笔路。
                    long hwBS = req.GetProperty("hwnd").GetInt64();
                    int rx = req.GetProperty("x").GetInt32();
                    int ry = req.GetProperty("y").GetInt32();
                    int rw = req.GetProperty("w").GetInt32();
                    int rh = req.GetProperty("h").GetInt32();
                    int step = req.TryGetProperty("step", out var pst) ? Math.Max(1, pst.GetInt32()) : 8;
                    int thresh = req.TryGetProperty("threshold", out var pth) ? pth.GetInt32() : 128;
                    var ihBS = new IntPtr(hwBS);
                    var (buf, bw, bh, okc) = Gdi.PrintWindowCapture(ihBS);
                    if (!okc) return new { ok = false, error = "capture-failed" };
                    Win.RECT rwb; Win.GetWindowRect(ihBS, out rwb);
                    var rows = new List<object>();
                    for (int yy = ry; yy < ry + rh && yy < bh; yy += step)
                    {
                        if (yy < 0) continue;
                        var segs = new List<int[]>();
                        bool inSeg = false; int segStart = 0;
                        for (int xx = Math.Max(0, rx); xx < rx + rw && xx < bw; xx++)
                        {
                            int o = (yy * bw + xx) * 4;
                            int b = buf[o], g2 = buf[o + 1], r2 = buf[o + 2];
                            int lum = (r2 * 299 + g2 * 587 + b * 114) / 1000;
                            bool black = lum < thresh;
                            if (black && !inSeg) { inSeg = true; segStart = xx; }
                            else if (!black && inSeg) { inSeg = false; segs.Add(new[] { segStart, xx - 1 }); }
                        }
                        if (inSeg) segs.Add(new[] { segStart, Math.Min(rx + rw, bw) - 1 });
                        if (segs.Count > 0) rows.Add(new { y = yy, segs });
                    }
                    return new { ok = true, window = new { x = rwb.L, y = rwb.T, w = bw, h = bh }, step, threshold = thresh, rows };
                }
            case "preflight":
                {
                    // 操作前检查（8 项一次拿全）。为什么必须原子：拆成多次查询时，
                    // 两次查询之间的状态变化正好就是"我发现不了界面变动"的根源。
                    //
                    // 覆盖：① hwnd 有效 ② 可见/最小化/被遮挡/cloaked ③ 位置是否变了
                    //       ④ 坐标属于谁 ⑤ 目标控件还在不在原位 ⑥ 有没有别人在动
                    //       ⑦ 会留下什么副作用 ⑧（证据哈希由工具层补）
                    long hwPF = 0;
                    if (req.TryGetProperty("hwnd", out var phwPF)) hwPF = phwPF.GetInt64();
                    var expectRectPF = new int[4];
                    if (req.TryGetProperty("expectRect", out var per) && per.ValueKind == JsonValueKind.Object)
                    {
                        expectRectPF[0] = per.TryGetProperty("x", out var pv1) ? pv1.GetInt32() : 0;
                        expectRectPF[1] = per.TryGetProperty("y", out var pv2) ? pv2.GetInt32() : 0;
                        expectRectPF[2] = per.TryGetProperty("w", out var pv3) ? pv3.GetInt32() : 0;
                        expectRectPF[3] = per.TryGetProperty("h", out var pv4) ? pv4.GetInt32() : 0;
                    }
                    string targetPF = req.TryGetProperty("target", out var ptg) ? ptg.GetString() : null;

                    object window = null;
                    IntPtr hPF = hwPF > 0 ? new IntPtr(hwPF) : IntPtr.Zero;
                    if (hPF != IntPtr.Zero)
                    {
                        bool valid = Win.IsWindow(hPF);
                        Win.RECT rPF; Win.GetWindowRect(hPF, out rPF);
                        int cloakedPF = 0;
                        try { Win.DwmGetWindowAttribute(hPF, 14, out cloakedPF, sizeof(int)); } catch { }
                        var sbPF = new StringBuilder(512); Win.GetWindowText(hPF, sbPF, 512);
                        bool moved = false; var delta = new { dx = 0, dy = 0, dw = 0, dh = 0 };
                        if (expectRectPF[2] > 0)
                        {
                            int dx = rPF.L - expectRectPF[0], dy = rPF.T - expectRectPF[1];
                            int dw = (rPF.R - rPF.L) - expectRectPF[2], dh = (rPF.B - rPF.T) - expectRectPF[3];
                            moved = dx != 0 || dy != 0 || dw != 0 || dh != 0;
                            delta = new { dx, dy, dw, dh };
                        }
                        window = new
                        {
                            valid,
                            title = sbPF.ToString(),
                            rect = new { x = rPF.L, y = rPF.T, w = rPF.R - rPF.L, h = rPF.B - rPF.T },
                            visible = Win.IsWindowVisible(hPF),
                            min = Win.IsIconic(hPF),
                            cloaked = cloakedPF != 0,
                            fg = Win.GetForegroundWindow() == hPF,
                            moved,
                            delta,
                        };
                    }

                    // ④ 每个坐标现在属于谁
                    var pointReports = new List<object>();
                    if (req.TryGetProperty("points", out var ppts) && ppts.ValueKind == JsonValueKind.Array)
                    {
                        foreach (var el in ppts.EnumerateArray())
                        {
                            int px2 = el.GetProperty("x").GetInt32(), py2 = el.GetProperty("y").GetInt32();
                            var hp = Win.WindowFromPointDeep(px2, py2);
                            var sb2 = new StringBuilder(256);
                            if (hp != IntPtr.Zero) Win.GetWindowText(hp, sb2, 256);
                            // 两个判据都给：
                            //  · onTarget（WindowFromPoint）：Win32 应用准；WinUI 会穿透到桌面（假阴性）
                            //  · inWindowRect（矩形包含）：WinUI 准；窗口被遮挡时假阳性
                            // 结合两者才能既挡住真误点、又不误杀 WinUI 应用。
                            bool inRect = false;
                            if (hPF != IntPtr.Zero)
                            {
                                Win.RECT rw; Win.GetWindowRect(hPF, out rw);
                                inRect = px2 >= rw.L && px2 < rw.R && py2 >= rw.T && py2 < rw.B;
                            }
                            pointReports.Add(new
                            {
                                x = px2, y = py2,
                                hwnd = (long)hp.ToInt64(),
                                title = sb2.ToString(),
                                onTarget = hPF != IntPtr.Zero && hp == hPF,
                                inWindowRect = inRect,
                                min = hp != IntPtr.Zero && Win.IsIconic(hp),
                            });
                        }
                    }

                    // ⑤ 目标控件还在不在原位
                    object targetReport = null;
                    if (targetPF != null && hPF != IntPtr.Zero)
                    {
                        try
                        {
                            var items = Uia.Run(hwPF);
                            Dictionary<string, object> hit = null;
                            foreach (var it in items)
                            {
                                var t3 = it.ContainsKey("text") ? Convert.ToString(it["text"]) : "";
                                if (t3 == targetPF) { hit = it; break; }
                            }
                            if (hit == null) targetReport = new { found = false, name = targetPF };
                            else
                            {
                                var rc = (Dictionary<string, object>)hit["rect"];
                                targetReport = new { found = true, name = targetPF, role = Convert.ToString(hit["role"]), rect = rc };
                            }
                        }
                        catch (Exception e) { targetReport = new { found = false, error = (e.InnerException ?? e).Message }; }
                    }

                    // ⑥ 有没有别人在动 / ② 输入空闲
                    int helperCount = 0;
                    try { helperCount = System.Diagnostics.Process.GetProcessesByName("SaHelper").Length; } catch { }
                    int hmDevices = 0;
                    try
                    {
                        using (var root = Microsoft.Win32.Registry.LocalMachine.OpenSubKey(@"SYSTEM\CurrentControlSet\Enum\ROOT\HIDCLASS"))
                        {
                            if (root != null) foreach (var n in root.GetSubKeyNames()) if (n.StartsWith("HM_", StringComparison.OrdinalIgnoreCase)) hmDevices++;
                        }
                    }
                    catch { }

                    // ⑦ 副作用：指针加速是否被改、HID 是否就绪
                    var accelNow = Win.GetMouseAccel();

                    return new
                    {
                        window,
                        points = pointReports,
                        target = targetReport,
                        concurrency = new
                        {
                            idleMs = Win.IdleMs(),
                            userActive = Win.IdleMs() < 300,
                            helperCount,
                            hidDevices = hmDevices,
                        },
                        sideEffects = new
                        {
                            mouseAccel = accelNow,
                            mouseAccelNeutralized = accelNow[0] == 0 && accelNow[1] == 0 && accelNow[2] == 0,
                            hidReady = HidVirtual.Ready,
                            hidKeyboard = HidVirtual.KeyboardProfile,
                            hidMouse = HidVirtual.MouseProfile,
                        },
                    };
                }
            case "click_verified":
                {
                    // 根治版"点按钮"：每次尝试都**重新拿 UIA 坐标**（窗口会动，缓存坐标必错），
                    // 点之前校验坐标归属，点之后验证窗口状态真的变了（expectContains），
                    // 不满足就重试。之前那套"拿一次坐标→点→done:true"就是这个坑的来源：
                    // 窗口一动，点击静默落到别处，工具没切换而调用方以为成功了。
                    GuardInject();
                    long hwndCV = req.GetProperty("hwnd").GetInt64();
                    string nameCV = req.GetProperty("name").GetString();
                    string roleCV = req.TryGetProperty("role", out var prc) ? prc.GetString() : null;
                    string expectCV = req.TryGetProperty("expectContains", out var pec) ? pec.GetString() : null;
                    int maxTry = req.TryGetProperty("maxAttempts", out var pma) ? Math.Max(1, Math.Min(6, pma.GetInt32())) : 3;
                    var tr = new List<object>();
                    var ih2 = new IntPtr(hwndCV);
                    if (Win.IsIconic(ih2)) { Win.ShowWindow(ih2, 9); Thread.Sleep(350); }
                    Win.SetForegroundWindow(ih2); Thread.Sleep(150);
                    // 关键：必须置顶。DSH 主窗口是 2582×1550 覆盖全屏，光有前台焦点不够——
                    // 实测铅笔按钮坐标 (622,314) 的归属窗口是 "DeepSeek Harness"，
                    // 点多少次都落在 DSH 上，而 done 一直是 true。
                    Win.SetWindowPos(ih2, Win.HWND_TOPMOST, 0, 0, 0, 0, Win.SWP_NOMOVE | Win.SWP_NOSIZE | Win.SWP_SHOWWINDOW);
                    Thread.Sleep(220);

                    for (int attempt = 1; attempt <= maxTry; attempt++)
                    {
                        List<Dictionary<string, object>> items;
                        try { items = Uia.Run(hwndCV); } catch { items = new List<Dictionary<string, object>>(); }
                        Dictionary<string, object> el = null;
                        foreach (var it in items)
                        {
                            var t = it.ContainsKey("text") ? Convert.ToString(it["text"]) : "";
                            var r = it.ContainsKey("role") ? Convert.ToString(it["role"]) : "";
                            if (t == nameCV && (roleCV == null || r == roleCV)) { el = it; break; }
                        }
                        if (el == null)
                        {
                            tr.Add(new { attempt, why = "element-not-found" });
                            Thread.Sleep(350); continue;
                        }
                        var rect = (Dictionary<string, object>)el["rect"];
                        int cxx = Convert.ToInt32(rect["x"]) + Convert.ToInt32(rect["w"]) / 2;
                        int cyy = Convert.ToInt32(rect["y"]) + Convert.ToInt32(rect["h"]) / 2;
                        var hAtC = Win.WindowFromPointDeep(cxx, cyy);
                        if (hAtC != ih2)
                        {
                            var sbW = new StringBuilder(256);
                            if (hAtC != IntPtr.Zero) Win.GetWindowText(hAtC, sbW, 256);
                            tr.Add(new { attempt, why = "point-not-on-target", at = new { x = cxx, y = cyy }, gotTitle = sbW.ToString() });
                            Thread.Sleep(300); continue;
                        }
                        Win.MouseMove(cxx, cyy); Thread.Sleep(35);
                        Win.MouseButton(0x0002, 0x0004, 1, 40);
                        Thread.Sleep(420);
                        if (expectCV != null)
                        {
                            List<Dictionary<string, object>> items2;
                            try { items2 = Uia.Run(hwndCV); } catch { items2 = new List<Dictionary<string, object>>(); }
                            bool hit = false;
                            foreach (var it in items2)
                            {
                                var t2 = it.ContainsKey("text") ? Convert.ToString(it["text"]) : "";
                                if (t2 != null && t2.Contains(expectCV)) { hit = true; break; }
                            }
                            tr.Add(new { attempt, clicked = new { x = cxx, y = cyy }, verified = hit });
                            if (hit) return new { done = true, attempts = attempt, clicked = new { x = cxx, y = cyy }, verifiedBy = expectCV, trace = tr };
                            Thread.Sleep(250); continue;
                        }
                        return new { done = true, attempts = attempt, clicked = new { x = cxx, y = cyy }, trace = tr };
                    }
                    return new { done = false, error = "click-verified-failed", name = nameCV, expect = expectCV, trace = tr };
                }
            case "window_move":
                {
                    long mh = req.GetProperty("hwnd").GetInt64();
                    int mx = req.GetProperty("x").GetInt32(), my = req.GetProperty("y").GetInt32();
                    int mw = req.TryGetProperty("w", out var pmw) ? pmw.GetInt32() : 0;
                    int mhh = req.TryGetProperty("h", out var pmh) ? pmh.GetInt32() : 0;
                    var ih = new IntPtr(mh);
                    if (Win.IsIconic(ih)) { Win.ShowWindow(ih, 9); Thread.Sleep(350); }
                    bool okMove = Win.SetWindowPos(ih, Win.HWND_NOTOPMOST, mx, my, mw, mhh, Win.SWP_NOACTIVATE | Win.SWP_SHOWWINDOW);
                    Thread.Sleep(220);
                    Win.RECT r2; Win.GetWindowRect(ih, out r2);
                    return new { done = okMove, rect = new { x = r2.L, y = r2.T, w = r2.R - r2.L, h = r2.B - r2.T } };
                }
            case "topmost":
                {
                    // 浏览器被最大化窗口/置顶窗口遮挡时，临时把目标窗口抬到最上层，
                    // 保证截图截到的是它，而不是盖在上面的其它窗口。
                    long th = req.GetProperty("hwnd").GetInt64();
                    bool on = !req.TryGetProperty("on", out var pon) || pon.GetBoolean();
                    var hw = new IntPtr(th);
                    bool ok = Win.SetWindowPos(hw, on ? Win.HWND_TOPMOST : Win.HWND_NOTOPMOST, 0, 0, 0, 0,
                        Win.SWP_NOMOVE | Win.SWP_NOSIZE | Win.SWP_SHOWWINDOW);
                    if (on)
                    {
                        Win.FocusWindow(th);
                        Thread.Sleep(220);
                    }
                    return new { done = true, topmost = on, ok, hwnd = th };
                }
            case "frames_start":
                {
                    int fps = req.TryGetProperty("fps", out var pf) ? pf.GetInt32() : 60;
                    if (fps < 1) fps = 1;
                    if (fps > 240) fps = 240;
                    int iv = Math.Max(4, (int)Math.Round(1000.0 / fps));
                    FrameHub.TargetFps = fps;
                    string lp = req.TryGetProperty("path", out var pp) ? pp.GetString() : null;
                    if (!string.IsNullOrEmpty(lp)) FrameHub.OpenFrameLog(lp);
                    FrameHub.ResetStats();
                    FrameHub.SetInterval(iv);
                    FrameHub.Acquire();
                    return new { running = true, targetFps = fps, intervalMs = iv, logPath = lp ?? "" };
                }
            case "frames_stats":
                return FrameHub.Stats();
            case "frames_stop":
                {
                    var st = FrameHub.Stats();
                    FrameHub.CloseFrameLog();
                    FrameHub.Stop();
                    return st;
                }
            case "scroll":
                {
                    GuardInject();
                    Win.MouseWheel(req.GetProperty("amount").GetInt32() * 120);
                    return new { done = true };
                }
            case "type":
                {
                    GuardInject();
                    string text = req.GetProperty("text").GetString();
                    Win.TypeText(text);
                    return new { done = true, chars = text.Length };
                }
            case "key":
                {
                    GuardInject();
                    ushort vk2 = Win.VkOf(req.GetProperty("name").GetString());
                    bool sc2 = req.TryGetProperty("scancode", out var psc2) && psc2.ValueKind == JsonValueKind.True;
                    if (sc2) Win.KeyPressSc(vk2); else Win.KeyPress(vk2);
                    return new { done = true, mode = sc2 ? "scancode" : "vk" };
                }
            case "hotkey":
                {
                    GuardInject();
                    var keys = req.GetProperty("keys").EnumerateArray().Select(x => x.GetString()).ToArray();
                    bool sc = req.TryGetProperty("scancode", out var psc) && psc.ValueKind == JsonValueKind.True;
                    if (sc)
                    {
                        // 扫描码模式：按下顺序、抬起逆序（与真键盘一致）
                        var vks = keys.Select(k => Win.VkOf(k)).ToArray();
                        foreach (var vk in vks) Win.KeyDownSc(vk);
                        Thread.Sleep(18);
                        for (int i = vks.Length - 1; i >= 0; i--) Win.KeyUpSc(vks[i]);
                        return new { done = true, keys, mode = "scancode" };
                    }
                    Win.Hotkey(keys);
                    return new { done = true, keys, mode = "vk" };
                }
            case "cursor_get":
                {
                    Win.GetCursorPos(out var cp);
                    return new { x = cp.X, y = cp.Y };
                }
            // ── "我点在了谁身上"：坐标 → 顶层窗口 ──
            // 为什么需要：点击/拖拽返回 done:true 只说明"命令发出去了"，
            // 不代表落在了预期窗口上。窗口最小化/被遮挡/移走时，点击会静默打到别的窗口，
            // 而调用方（AI）看不出任何异常 —— 这是最容易产生假成功的地方。
            case "point_window":
                {
                    int px = req.GetProperty("x").GetInt32(), py = req.GetProperty("y").GetInt32();
                    var h0 = Win.WindowFromPointDeep(px, py);   // 穿透子窗口拿顶层
                    if (h0 == IntPtr.Zero) return new { ok = false, error = "no-window-at-point", x = px, y = py };
                    var sbT = new StringBuilder(512); Win.GetWindowText(h0, sbT, 512);
                    Win.RECT r; Win.GetWindowRect(h0, out r);
                    int cloaked = 0; Win.DwmGetWindowAttribute(h0, 14, out cloaked, sizeof(int));
                    return new
                    {
                        ok = true, x = px, y = py,
                        hwnd = (long)h0.ToInt64(),
                        title = sbT.ToString(),
                        cls = Win.ClassNameOf(h0),
                        rect = new { x = r.L, y = r.T, w = r.R - r.L, h = r.B - r.T },
                        fg = Win.GetForegroundWindow() == h0,
                        min = Win.IsIconic(h0),
                        visible = Win.IsWindowVisible(h0),
                        cloaked = cloaked != 0,
                    };
                }
            // ── 虚拟 HID 设备（HIDMaestro UMDF2 驱动）──
            case "hid_init":
                {
                    string kb = req.TryGetProperty("keyboard", out var pkb) ? pkb.GetString() : null;
                    string ms = req.TryGetProperty("mouse", out var pms) ? pms.GetString() : null;
                    bool okHid = HidVirtual.Ensure(kb, ms);
                    return new { ok = okHid, ready = HidVirtual.Ready, keyboard = HidVirtual.KeyboardProfile, mouse = HidVirtual.MouseProfile, error = HidVirtual.LastError };
                }
            case "hid_api":
                return new { lines = HidVirtual.DescribeApi() };
            case "hid_status":
                return new { ready = HidVirtual.Ready, keyboard = HidVirtual.KeyboardProfile, mouse = HidVirtual.MouseProfile, error = HidVirtual.LastError };
            case "hid_verify":
                {
                    // 光看 HidVirtual.Ready 会假成功：设备可能已被外部（cleanup / 另一个 helper / 手动卸载）
                    // 移除，而 HMContext 仍返回成功。这里直接数注册表里实际存在的 HM_ 设备节点。
                    int cnt = 0;
                    var names = new List<string>();
                    try
                    {
                        using (var root = Microsoft.Win32.Registry.LocalMachine.OpenSubKey(@"SYSTEM\CurrentControlSet\Enum\ROOT\HIDCLASS"))
                        {
                            if (root != null)
                            {
                                foreach (var n in root.GetSubKeyNames())
                                {
                                    if (n.StartsWith("HM_", StringComparison.OrdinalIgnoreCase)) { cnt++; if (names.Count < 8) names.Add(n); }
                                }
                            }
                        }
                    }
                    catch { }
                    return new { count = cnt, names, ready = HidVirtual.Ready };
                }
            case "hid_dispose":
                HidVirtual.Dispose();
                return new { done = true, ready = HidVirtual.Ready };
            case "hid_key":
                {
                    GuardInject();
                    var names = req.TryGetProperty("keys", out var pk) ? pk.EnumerateArray().Select(x => x.GetString()).ToArray() : new string[0];
                    string single = req.TryGetProperty("name", out var pn2) ? pn2.GetString() : null;
                    if (single != null && names.Length == 0) names = new[] { single };
                    int hold = req.TryGetProperty("holdMs", out var ph2) ? ph2.GetInt32() : 30;
                    var usages = new List<byte>();
                    var unknown = new List<string>();
                    foreach (var n in names)
                    {
                        // 也允许直接给 HID usage（形如 u:0x04）
                        if (n.StartsWith("u:"))
                        {
                            if (byte.TryParse(n.Substring(2), System.Globalization.NumberStyles.HexNumber, null, out var uv)) usages.Add(uv);
                            else unknown.Add(n);
                            continue;
                        }
                        var u = HidVirtual.VkToUsage(Win.VkOf(n));
                        if (u.HasValue) usages.Add(u.Value); else unknown.Add(n);
                    }
                    if (usages.Count == 0) return new { done = false, error = "没有可映射的键", unknown };
                    bool okKey = HidVirtual.TapKeys(usages, hold);
                    return new { done = okKey, via = "hid", usages = usages.Select(x => "0x" + x.ToString("X2")).ToArray(), unknown, ready = HidVirtual.Ready, error = HidVirtual.LastError };
                }
            case "hid_mouse":
                {
                    GuardInject();
                    int hdx = req.TryGetProperty("dx", out var pdx) ? pdx.GetInt32() : 0;
                    int hdy = req.TryGetProperty("dy", out var pdy) ? pdy.GetInt32() : 0;
                    int btn = req.TryGetProperty("buttons", out var pb) ? pb.GetInt32() : 0;
                    int wh = req.TryGetProperty("wheel", out var pw2) ? pw2.GetInt32() : 0;
                    bool okM = true;
                    if (wh != 0)
                    {
                        // HID 滚轮字段是 1 字节有符号（-127..127）：传 -600 会被截断成一个随机小值。
                        // 按每次 ≤120 分批发，跟真人滚多格的行为一致。
                        int times = Math.Max(1, Math.Min(20, (Math.Abs(wh) + 119) / 120));
                        int step = wh / times;
                        if (step == 0) step = wh > 0 ? 1 : -1;
                        for (int i = 0; i < times; i++)
                        {
                            if (!HidVirtual.SubmitMouse(hdx, hdy, btn, Math.Clamp(step, -127, 127))) { okM = false; break; }
                            Thread.Sleep(15);
                        }
                        // 位移只在第一批发，避免重复移动
                        if (okM && (hdx != 0 || hdy != 0)) okM = HidVirtual.SubmitMouse(hdx, hdy, btn, 0);
                    }
                    else
                    {
                        okM = HidVirtual.SubmitMouse(hdx, hdy, btn, 0);
                    }
                    return new { done = okM, via = "hid", ready = HidVirtual.Ready, wheel = wh, error = HidVirtual.LastError };
                }
            case "mouse_rel":
                {
                    GuardInject();
                    int dx = req.GetProperty("dx").GetInt32();
                    int dy = req.GetProperty("dy").GetInt32();
                    int n = req.TryGetProperty("times", out var pt) ? Math.Max(1, Math.Min(50, pt.GetInt32())) : 1;
                    for (int i = 0; i < n; i++) { Win.MouseMoveRel(dx, dy); Thread.Sleep(8); }
                    return new { done = true, dx, dy, times = n, mode = "relative" };
                }
            case "clipboard_get":
                return new { text = Win.ClipboardGet() };
            case "clipboard_set":
                {
                    string text = req.GetProperty("text").GetString();
                    return new { done = Win.ClipboardSet(text), chars = text.Length };
                }
            case "focus":
                {
                    long hwnd = req.TryGetProperty("hwnd", out var phw2) ? phw2.GetInt64() : 0;
                    if (hwnd == 0 && req.TryGetProperty("title", out var ptt))
                        hwnd = Win.FindWindowByTitle(ptt.GetString());
                    if (hwnd == 0) return new { done = false, error = "no window (hwnd=0, title not found)" };
                    return new { done = Win.FocusWindow(hwnd), hwnd };
                }

            case "stop": lock (LockObj) { locked = true; } return new { locked = true };
            case "resume": lock (LockObj) { locked = false; } return new { locked = false };
            case "overlay_open":
                {
                    int sw = Gdi.ScreenW(), sh = Gdi.ScreenH();
                    int w = req.TryGetProperty("w", out var pw) ? pw.GetInt32() : 480;
                    int h = req.TryGetProperty("h", out var ph) ? ph.GetInt32() : 270;
                    int x = req.TryGetProperty("x", out var px) ? px.GetInt32() : sw - w - 40;
                    int y = req.TryGetProperty("y", out var py) ? py.GetInt32() : sh - h - 80;
                    Overlay.Open(x, y, w, h);
                    bool visible = Overlay.WaitReady(3000);
                    return new { open = true, visible, rect = new { x, y, w, h } };
                }
            case "overlay_resize":
                {
                    int nw = Math.Clamp(req.TryGetProperty("w", out var pw2) ? pw2.GetInt32() : 480, 120, 2000);
                    int nh = Math.Clamp(req.TryGetProperty("h", out var ph2) ? ph2.GetInt32() : 270, 120, 2000);
                    int force = req.TryGetProperty("aspect", out var pas) ? pas.GetInt32() : 0;  // 1=横 2=竖 3=方
                    bool ok2 = Overlay.Resize(nw, nh, force);
                    return new { resized = ok2, w = nw, h = nh, aspect = force == 1 ? "landscape" : force == 2 ? "portrait" : force == 3 ? "square" : "custom" };
                }
            case "overlay_close": Overlay.Close(); return new { open = false };
            case "overlay_set":
                {
                    lock (Overlay.Sync)
                    {
                        if (req.TryGetProperty("region", out var rg) && rg.ValueKind == JsonValueKind.Object)
                        {
                            Overlay.hasRect = true;
                            Overlay.attRect = new Rectangle(rg.GetProperty("x").GetInt32(), rg.GetProperty("y").GetInt32(), rg.GetProperty("w").GetInt32(), rg.GetProperty("h").GetInt32());
                        }
                        if (req.TryGetProperty("gaze", out var gz) && gz.ValueKind == JsonValueKind.Object)
                        {
                            Overlay.hasGaze = true;
                            Overlay.gazePt = new Point(gz.GetProperty("x").GetInt32(), gz.GetProperty("y").GetInt32());
                        }
                        if (req.TryGetProperty("clearRegion", out var cr) && cr.GetBoolean()) Overlay.hasRect = false;
                        if (req.TryGetProperty("clearGaze", out var cg) && cg.GetBoolean()) Overlay.hasGaze = false;
                        if (req.TryGetProperty("note", out var nt)) Overlay.note = nt.GetString() ?? "";
                        if (req.TryGetProperty("subtitle", out var sb))
                        {
                            Overlay.subtitle = sb.GetString() ?? "";
                            Overlay.subtitleAt = DateTime.UtcNow.Ticks;
                            try { Overlay.form?.Invalidate(); } catch { }
                        }
                    }
                    // frame 状态一起回：黑屏时能立刻判断是「没有帧」还是「画不出来」，
                    // 不用再猜（这两种原因的修法完全不同）。
                    return new
                    {
                        hasRect = Overlay.hasRect, hasGaze = Overlay.hasGaze,
                        note = Overlay.note, subtitle = Overlay.subtitle, subtitleLen = (Overlay.subtitle ?? "").Length,
                        open = Overlay.IsOpen,   // JS 侧据此校正 overlayOpen（用户双击关窗后状态会漂）
                        frame = new { present = Overlay.frame != null, w = Overlay.fw, h = Overlay.fh, stamp = Overlay.frameStamp, fps = Math.Round(Overlay.fps, 1) },
                        captureExcluded = true,
                    };
                }
            case "overlay_status":
                return new
                {
                    open = Overlay.IsOpen,
                    note = Overlay.note, subtitle = Overlay.subtitle,
                    frame = new { present = Overlay.frame != null, w = Overlay.fw, h = Overlay.fh, stamp = Overlay.frameStamp, fps = Math.Round(Overlay.fps, 1) },
                };
            case "watch_start":
                {
                    int iv = req.TryGetProperty("intervalMs", out var pi) ? pi.GetInt32() : 1000;
                    Watch.Start(iv);
                    return new { watching = true, intervalMs = Watch.IntervalMs };
                }
            case "watch_stop":
                {
                    Watch.Stop();
                    bool keepOvW = req.TryGetProperty("keepOverlay", out var pkow) && pkow.GetBoolean();
                    if (!keepOvW && !Infer.Running && !Interpret.Running) Overlay.Close();
                    return new { watching = false, overlayClosed = !keepOvW && !Overlay.IsOpen };
                }
            case "watch_status":
                {
                    var mr = Watch.MotionRect;
                    var fr = Watch.FocusRect;
                    return new
                    {
                        watching = Watch.IsWatching,
                        intervalMs = Watch.IntervalMs,
                        effectiveMs = Watch.EffectiveMs,   // 自适应后的实际间隔（自己浮动，不是固定值）
                        loopFrames = Watch.LoopFrames,
                        changeEmits = Watch.ChangeEmits,
                        lastChangeError = Watch.LastChangeError,
                        motion = Watch.Motion,
                        motionRatio = Math.Round(Watch.MotionRatio, 4),
                        motionRect = mr.IsEmpty ? null : new { x = mr.X, y = mr.Y, w = mr.Width, h = mr.Height },
                        focus = fr.IsEmpty ? null : new { x = fr.X, y = fr.Y, w = fr.Width, h = fr.Height },
                    };
                }
            case "char_register":
                {
                    string name = req.GetProperty("name").GetString();
                    string path = req.TryGetProperty("path", out var pcr) ? pcr.GetString() : null;
                    byte[] buf; int w, h;
                    if (!string.IsNullOrEmpty(path)) { var (b, ww, hh) = ImageFile.Load(path); buf = b; w = ww; h = hh; }
                    else { int sw = Gdi.ScreenW(), sh = Gdi.ScreenH(); (buf, w, h) = Gdi.CaptureOwn(0, 0, sw, sh); }
                    bool hasRegion = req.TryGetProperty("x", out _) && req.TryGetProperty("y", out _) && req.TryGetProperty("w", out _) && req.TryGetProperty("h", out _);
                    int rx = hasRegion ? req.GetProperty("x").GetInt32() : 0;
                    int ry = hasRegion ? req.GetProperty("y").GetInt32() : 0;
                    int rw = hasRegion ? req.GetProperty("w").GetInt32() : 0;
                    int rh = hasRegion ? req.GetProperty("h").GetInt32() : 0;
                    if (hasRegion) { }
                    else
                    {
                        var det = YoloDetect.Run(buf, w, h, true);
                        var items = (det.TryGetValue("items", out var iv) && iv is List<Dictionary<string, object>> l) ? l : new List<Dictionary<string, object>>();
                        var person = items.Where(i => Convert.ToString(i["label"]) == "person").OrderByDescending(i => Convert.ToDouble(i["w"]) * Convert.ToDouble(i["h"])).FirstOrDefault();
                        if (person == null) return new { ok = false, error = "未检测到人物，请指定区域 x/y/w/h" };
                        rx = Convert.ToInt32(person["x"]); ry = Convert.ToInt32(person["y"]); rw = Convert.ToInt32(person["w"]); rh = Convert.ToInt32(person["h"]);
                    }
                    var emb = ClipScene.Embed(buf, w, h, rx, ry, rw, rh);
                    if (emb == null) return new { ok = false, error = "区域无效" };
                    CharId.Register(name, emb);
                    if (req.TryGetProperty("note", out var pn) && pn.GetString() != null) CharId.SetNote(name, pn.GetString());
                    return new { ok = true, name, dim = emb.Length, rect = new { x = rx, y = ry, w = rw, h = rh }, total = CharId.Names().Count };
                }
            case "char_list":
                return new { count = CharId.Names().Count, characters = CharId.List() };
            case "char_merge":
                {
                    string from = req.GetProperty("from").GetString();
                    string to = req.GetProperty("to").GetString();
                    return new { ok = CharId.Merge(from, to), from, to, count = CharId.Names().Count };
                }
            case "char_note":
                {
                    string name = req.GetProperty("name").GetString();
                    string note = req.GetProperty("note").GetString();
                    return new { ok = CharId.SetNote(name, note), name, note };
                }
            case "char_unknowns":
                return new { count = CharId.ListUnknowns().Count, unknowns = CharId.ListUnknowns() };
            case "char_promote":
                {
                    string id = req.GetProperty("unknown").GetString();
                    string name = req.GetProperty("name").GetString();
                    return new { ok = CharId.Promote(id, name), from = id, name, count = CharId.Names().Count };
                }
            case "char_ignore":
                {
                    string uid = req.TryGetProperty("unknown", out var pu) ? pu.GetString()
                        : (req.TryGetProperty("targetId", out var pt) ? pt.GetString()
                        : (req.TryGetProperty("id", out var pid) && pid.ValueKind == JsonValueKind.String ? pid.GetString() : null));
                    if (string.IsNullOrEmpty(uid)) throw new Exception("缺少 unknown/id 参数");
                    return new { ok = CharId.Ignore(uid), id = uid };
                }
            case "char_delete":
                {
                    string name = req.GetProperty("name").GetString();
                    return new { ok = CharId.Delete(name), name, count = CharId.Names().Count };
                }
            case "char_rename":
                {
                    string from = req.GetProperty("from").GetString();
                    string to = req.GetProperty("to").GetString();
                    return new { ok = CharId.Rename(from, to), from, to, count = CharId.Names().Count };
                }
            case "char_match":
                {
                    string path = req.TryGetProperty("path", out var pcm) ? pcm.GetString() : null;
                    byte[] buf; int w, h;
                    if (!string.IsNullOrEmpty(path)) { var (b, ww, hh) = ImageFile.Load(path); buf = b; w = ww; h = hh; }
                    else { int sw = Gdi.ScreenW(), sh = Gdi.ScreenH(); (buf, w, h) = Gdi.CaptureOwn(0, 0, sw, sh); }
                    bool hasRegion = req.TryGetProperty("x", out _) && req.TryGetProperty("y", out _) && req.TryGetProperty("w", out _) && req.TryGetProperty("h", out _);
                    var results = new List<Dictionary<string, object>>();
                    if (hasRegion)
                    {
                        int mx = req.GetProperty("x").GetInt32(), my = req.GetProperty("y").GetInt32();
                        int mw = req.GetProperty("w").GetInt32(), mh = req.GetProperty("h").GetInt32();
                        var emb = ClipScene.Embed(buf, w, h, mx, my, mw, mh);
                        var (nm, sc, uid) = CharId.MatchOrUnknown(emb);
                        results.Add(new Dictionary<string, object> { { "name", nm }, { "unknownId", uid }, { "score", Math.Round(sc, 3) }, { "note", nm != null ? CharId.NoteOf(nm) : null }, { "rect", new { x = mx, y = my, w = mw, h = mh } } });
                    }
                    else
                    {
                        var det = YoloDetect.Run(buf, w, h, true);
                        var items = (det.TryGetValue("items", out var iv2) && iv2 is List<Dictionary<string, object>> l2) ? l2 : new List<Dictionary<string, object>>();
                        foreach (var per in items.Where(i => Convert.ToString(i["label"]) == "person"))
                        {
                            int bx = Convert.ToInt32(per["x"]), by = Convert.ToInt32(per["y"]), bw = Convert.ToInt32(per["w"]), bh = Convert.ToInt32(per["h"]);
                            var emb = ClipScene.Embed(buf, w, h, bx, by, bw, bh);
                            var (nm, sc, uid) = CharId.MatchOrUnknown(emb);
                            results.Add(new Dictionary<string, object> { { "name", nm }, { "unknownId", uid }, { "score", Math.Round(sc, 3) }, { "note", nm != null ? CharId.NoteOf(nm) : null }, { "rect", new { x = bx, y = by, w = bw, h = bh } } });
                        }
                    }
                    return new { registered = CharId.Names(), matches = results };
                }
            case "animeface":
                {
                    string path = req.TryGetProperty("path", out var paf) ? paf.GetString() : null;
                    byte[] buf; int w, h;
                    if (!string.IsNullOrEmpty(path)) { var (b, ww, hh) = ImageFile.Load(path); buf = b; w = ww; h = hh; }
                    else { int sw = Gdi.ScreenW(), sh = Gdi.ScreenH(); (buf, w, h) = Gdi.CaptureOwn(0, 0, sw, sh); }
                    float cf = req.TryGetProperty("conf", out var pcf) ? (float)pcf.GetDouble() : 0.25f;
                    int mf = req.TryGetProperty("maxFaces", out var pmf) ? pmf.GetInt32() : 20;
                    var res = AnimeFaceDetect.Run(buf, w, h, cf, mf);
                    res["rect"] = new { x = 0, y = 0, w, h };
                    return res;
                }
            case "display_info":
            {
                // 屏幕坐标系全景：三套坐标 + 官方换算公式。
                // 为什么需要这个：本插件里坐标要跨三套系统 ——
                //   ① 图片像素（截图 / 网页给的图片 / OCR 输出的框）
                //   ② 浏览器 CSS 像素 = 逻辑像素（DOM 的 getBoundingClientRect、UIA、WinForms 客户区）
                //   ③ 屏幕物理像素（SendInput / SetCursorPos / 大部分截图 API）
                // 三者两两之间都有比例，混用一次就偏几十到几百像素，而且"工具返回 success"看不出来。
                IntPtr dc = Gdi.GetDC(IntPtr.Zero);
                int physW = dc != IntPtr.Zero ? Gdi.GetDeviceCaps(dc, 118) : 0;   // DESKTOPHORZRES 物理宽
                int physH = dc != IntPtr.Zero ? Gdi.GetDeviceCaps(dc, 117) : 0;   // DESKTOPVERTRES 物理高
                int dpiX = dc != IntPtr.Zero ? Gdi.GetDeviceCaps(dc, 88) : 0;     // LOGPIXELSX（96 = 100%）
                int dpiY = dc != IntPtr.Zero ? Gdi.GetDeviceCaps(dc, 90) : 0;     // LOGPIXELSY
                if (dc != IntPtr.Zero) Gdi.ReleaseDC(IntPtr.Zero, dc);
                // ⚠️ 这个进程设了 PER_MONITOR_AWARE_V2，GetSystemMetrics 返回的是**物理**尺寸，
                // 不能拿它当"逻辑尺寸"—— 实测 150% 缩放下它照样返回 2560（与 DESKTOPHORZRES 相同），
                // 于是 physW/logiW 恒等于 1，scale 被算成 1.0，这是本插件早期最容易踩的坑。
                // 正确做法：scale 由 DPI 推（96 = 100%），logical 由 physical/scale 推。
                int smW = Gdi.GetSystemMetrics(0);   // DPI-aware 下 = 物理，仅作参考
                int smH = Gdi.GetSystemMetrics(1);
                if (physW <= 0) physW = smW > 0 ? smW : 1920;
                if (physH <= 0) physH = smH > 0 ? smH : 1080;
                if (dpiX <= 0) dpiX = 96;
                if (dpiY <= 0) dpiY = 96;
                double sx = dpiX / 96.0;
                double sy = dpiY / 96.0;
                if (sx <= 0) sx = 1.0;
                if (sy <= 0) sy = 1.0;
                int logiW = (int)Math.Round(physW / sx);
                int logiH = (int)Math.Round(physH / sy);
                return new
                {
                    physical = new { w = physW, h = physH },   // 输入注入 / SendInput 用这套
                    logical = new { w = logiW, h = logiH },    // 浏览器 CSS px、UIA、WinForms 用这套
                    dpi = new { x = dpiX, y = dpiY },
                    scale = new { x = Math.Round(sx, 4), y = Math.Round(sy, 4), percent = (int)Math.Round(sx * 100) },
                    formulas = new
                    {
                        cssToPhysical = "physical = css * scale.x",
                        physicalToCss = "css = physical / scale.x",
                        imageToPhysical = "physical = image * (physical.w / image.w)",
                        imageToCss = "css = image * (logical.w / image.w)",
                    },
                    // 进程已设 PER_MONITOR_AWARE_V2，上面的数字都是真物理像素，不是被系统缩放过的值
                    dpiAware = true,
                };
            }
            case "launch_as_user":
            {
                // 以**当前登录用户**身份启动一个进程。
                // 为什么需要：本进程以 SYSTEM 运行，而 Chromium 系浏览器拒绝在 SYSTEM 下启动
                // （实测 Edge 直接 exit=1002、stderr 全空、端口不开）。
                // SYSTEM 有 SeTcbPrivilege，可以 WTSQueryUserToken 拿到交互会话的用户令牌，
                // 用 CreateProcessAsUser 降权拉起 —— 这样浏览器就跑在真正的桌面会话里，
                // profile / cookie / GPU 全都正常。
                string exe = req.TryGetProperty("exe", out var pexe) ? pexe.GetString() : null;
                string argLine = req.TryGetProperty("args", out var pargs) && pargs.ValueKind == JsonValueKind.Array
                    ? string.Join(" ", pargs.EnumerateArray().Select(a => a.GetString()))
                    : (req.TryGetProperty("argsLine", out var pline) ? pline.GetString() : "");
                string workDir = req.TryGetProperty("cwd", out var pcwd) ? pcwd.GetString() : null;
                if (string.IsNullOrEmpty(exe) || !System.IO.File.Exists(exe))
                    return new { ok = false, error = "exe not found: " + exe };

                uint sid = Spawn.WTSGetActiveConsoleSessionId();
                if (sid == 0xFFFFFFFF) return new { ok = false, error = "no active console session" };
                IntPtr userTok;
                if (!Spawn.WTSQueryUserToken(sid, out userTok) || userTok == IntPtr.Zero)
                    return new { ok = false, error = "WTSQueryUserToken failed for session " + sid + ", err=" + Marshal.GetLastWin32Error() };

                IntPtr primary = IntPtr.Zero;
                try
                {
                    // 需要 primary token 才能 CreateProcessAsUser（WTSQueryUserToken 给的是 impersonation token）
                    if (!Spawn.DuplicateTokenEx(userTok, 0xF01FF /* TOKEN_ALL_ACCESS */, IntPtr.Zero,
                        (int)2 /* SecurityImpersonation */, (int)1 /* TokenPrimary */, out primary))
                        return new { ok = false, error = "DuplicateTokenEx failed, err=" + Marshal.GetLastWin32Error() };

                    // 环境块要用用户的环境（否则浏览器读不到 %LOCALAPPDATA%，profile 会写到 SYSTEM 目录）
                    IntPtr env;
                    Spawn.CreateEnvironmentBlock(out env, primary, false);

                    var si = new Spawn.STARTUPINFO();
                    si.cb = Marshal.SizeOf(si);
                    si.lpDesktop = "winsta0\\default";   // 必须指定，否则进程在非交互桌面启动，看不见也拿不到 GPU
                    var pi = new Spawn.PROCESS_INFORMATION();
                    string cmdLine = "\"" + exe + "\" " + argLine;
                    bool created = Spawn.CreateProcessAsUser(primary, exe, cmdLine, IntPtr.Zero, IntPtr.Zero, false,
                        0x00000400 /* CREATE_UNICODE_ENVIRONMENT */, env, string.IsNullOrEmpty(workDir) ? null : workDir, ref si, out pi);
                    int lastErr = Marshal.GetLastWin32Error();
                    if (env != IntPtr.Zero) Spawn.DestroyEnvironmentBlock(env);
                    if (!created)
                        return new { ok = false, error = "CreateProcessAsUser failed, err=" + lastErr };
                    int pidOut = (int)pi.dwProcessId;
                    if (pi.hProcess != IntPtr.Zero) Spawn.CloseHandle(pi.hProcess);
                    if (pi.hThread != IntPtr.Zero) Spawn.CloseHandle(pi.hThread);
                    return new { ok = true, pid = pidOut, sessionId = sid, launchedBy = "user-token" };
                }
                finally
                {
                    if (primary != IntPtr.Zero) Spawn.CloseHandle(primary);
                    if (userTok != IntPtr.Zero) Spawn.CloseHandle(userTok);
                }
            }
            case "health":
                {
                    // 诊断用：npu 请求时先跑一次 EP 注册，把 WinMlStatus 带进返回值
            if (Providers.Requested == "npu") { try { Providers.EnsureWinMl(); } catch { } }
            string md = PaddleOcr.ModelDir();
                    string[] requiredModels =
                    {
                        Path.Combine(md, "ch_PP-OCRv4_det_infer.onnx"),
                        Path.Combine(md, "ch_PP-OCRv4_rec_infer.onnx"),
                        Path.Combine(md, "yolov8m.onnx"),
                        Path.Combine(md, "animeface", "model.onnx"),
                    };
                    var models = new Dictionary<string, object>();
                    foreach (var f in requiredModels) models[Path.GetFileName(Path.GetDirectoryName(f)) == "animeface" ? "animeface" : Path.GetFileNameWithoutExtension(f)] = File.Exists(f);
                    string clipLarge = Path.Combine(md, "chinese-clip-large", "image_encoder.onnx");
                    string clipBase = Path.Combine(md, "chinese-clip", "image_encoder.onnx");
                    string clip = File.Exists(clipLarge) ? "chinese-clip-large" : (File.Exists(clipBase) ? "chinese-clip" : null);
                    return new
                    {
                        ok = clip != null && File.Exists(Path.Combine(md, "ch_PP-OCRv4_det_infer.onnx")) && File.Exists(Path.Combine(md, "yolov8m.onnx")),
                        models,
                        clip,
                        faceModel = File.Exists(Path.Combine(md, "animeface", "model.onnx")),
                        characters = CharId.Names().Count,
                        unknowns = CharId.ListUnknowns().Count,
                        autoLearned = CharId.AutoLearnedCount,
                        workingSetMB = Math.Round(Process.GetCurrentProcess().WorkingSet64 / 1048576.0, 1),
                        providers = Providers.Available,
                        secureDesktop = Gdi.LastSecureDesktop,
                        privacyKeywords = Gdi.GetPrivacyKeywords(),
                        privacyRedactions = Gdi.PrivacyRedactedCount,
                        fgTitle = Win.ForegroundTitle(),
                        warming = WarmState.Warming,
                        warmDone = WarmState.Done,
                        warmMs = new { ocr = WarmState.OcrMs, yolo = WarmState.YoloMs, face = WarmState.FaceMs, clip = WarmState.ClipMs, cmd = WarmState.CommandMs },
                        sessionId = Process.GetCurrentProcess().SessionId,
                    };
                }
                case "winml_install":
                {
                    // 下载并注册 Windows ML 的认证 EP（OpenVINO = Intel NPU/GPU，NvTensorRTRTX = NVIDIA）。
                    // 这是**唯一**能让 onnxruntime 用上 Intel AI Boost 的官方路径：
                    // onnxruntime 官方没有 OpenVINO EP 的 nuget 包，Windows ML 在运行时按需下发。
                    var swAll = System.Diagnostics.Stopwatch.StartNew();
                    var log = new System.Collections.Generic.List<object>();
                    string err = null;
                    try
                    {
                        var catalog = Microsoft.Windows.AI.MachineLearning.ExecutionProviderCatalog.GetDefault();
                        foreach (var p in catalog.FindAllProviders())
                        {
                            var st = p.ReadyState.ToString();
                            if (st == "NotPresent")
                            {
                                var sw = System.Diagnostics.Stopwatch.StartNew();
                                try
                                {
                                    // EnsureReadyAsync 会真的从微软服务器下载（体积百 MB 级，可能较慢）
                                    p.EnsureReadyAsync().AsTask().GetAwaiter().GetResult();
                                    sw.Stop();
                                    log.Add(new { name = p.Name, action = "downloaded", ms = sw.ElapsedMilliseconds, now = p.ReadyState.ToString() });
                                }
                                catch (Exception ex)
                                {
                                    sw.Stop();
                                    log.Add(new { name = p.Name, action = "download-failed", ms = sw.ElapsedMilliseconds, error = ex.GetType().Name + ": " + ex.Message });
                                }
                            }
                            else
                            {
                                log.Add(new { name = p.Name, action = "already-" + st.ToLowerInvariant(), ms = 0 });
                            }
                        }
                        // 注册到 ONNX Runtime（进程级，之后 SessionOptions 能选到这些 EP）
                        catalog.RegisterCertifiedAsync().AsTask().GetAwaiter().GetResult();
                        log.Add(new { name = "register", action = "ok", ms = 0 });
                    }
                    catch (Exception ex)
                    {
                        err = ex.GetType().Name + ": " + ex.Message;
                    }
                    swAll.Stop();
                    return new { ok = err == null, ms = swAll.ElapsedMilliseconds, steps = log, error = err };
                }
                case "onnx_session_test":
                {
                    // 用当前 SA_ONNX_DEVICE 建一个 session，只为验证「这个模型能不能在该设备上编译」。
                    // 不跑推理，只看 InferenceSession 构造是否成功。
                    string p = req.TryGetProperty("path", out var pp) ? pp.GetString() : null;
                    if (string.IsNullOrEmpty(p) || !System.IO.File.Exists(p))
                        return new { ok = false, error = "path not found: " + p };
                    var sw = System.Diagnostics.Stopwatch.StartNew();
                    try
                    {
                        var (sess, backend) = Providers.CreateSession(p);
                        sw.Stop();
                        var r = new Dictionary<string, object> { ["ok"] = true, ["backend"] = backend, ["ms"] = sw.ElapsedMilliseconds };
                        try { r["inputs"] = sess.InputMetadata.Select(kv => kv.Key + ":" + string.Join("x", kv.Value.Dimensions)).ToList(); } catch { }
                        sess.Dispose();
                        return r;
                    }
                    catch (Exception ex)
                    {
                        sw.Stop();
                        return new { ok = false, ms = sw.ElapsedMilliseconds, error = ex.GetType().Name + ": " + ex.Message, winml = Providers.WinMlStatus, lastNpu = Providers.LastNpuError };
                    }
                }                case "winml_probe":
                {
                    // 探针：Windows ML 的 ExecutionProviderCatalog 能不能用、能拿到哪些 EP。
                    // 用途：判断本机 NPU 走 OpenVINO EP 的可行性（不改任何全局状态）。
                    var sw = System.Diagnostics.Stopwatch.StartNew();
                    var result = new System.Collections.Generic.Dictionary<string, object>();
                    try
                    {
                        var catalog = Microsoft.Windows.AI.MachineLearning.ExecutionProviderCatalog.GetDefault();
                        result["default"] = "ok";
                        var all = catalog.FindAllProviders();
                        var list = new System.Collections.Generic.List<object>();
                        foreach (var p in all)
                        {
                            list.Add(new { name = p.Name, ready = p.ReadyState.ToString() });
                        }
                        result["providers"] = list;
                        result["count"] = list.Count;
                    }
                    catch (Exception ex)
                    {
                        result["default"] = "fail";
                        result["error"] = ex.GetType().Name + ": " + ex.Message;
                    }
                    sw.Stop();
                    result["ms"] = sw.ElapsedMilliseconds;
                    return result;
                }
            case "profile":
                {
                    // 环境探测：决定「本地识别」与「视觉直传」两条通道各自能否跑、推荐哪条。
                    // 决策只看三件真事：可用执行器、模型文件、CPU 规模。
                    // 诊断用：npu 请求时先跑一次 EP 注册，把 WinMlStatus 带进返回值
            if (Providers.Requested == "npu") { try { Providers.EnsureWinMl(); } catch { } }
            string md = PaddleOcr.ModelDir();
                    var eps = Providers.Available;
                    bool hasDml = eps.Any(e => e.IndexOf("Dml", StringComparison.OrdinalIgnoreCase) >= 0);
                    bool hasCuda = eps.Any(e => e.IndexOf("Cuda", StringComparison.OrdinalIgnoreCase) >= 0);
                    bool hasTrt = eps.Any(e => e.IndexOf("Tensor", StringComparison.OrdinalIgnoreCase) >= 0);
                    bool ocrOk = File.Exists(Path.Combine(md, "ch_PP-OCRv4_det_infer.onnx")) && File.Exists(Path.Combine(md, "ch_PP-OCRv4_rec_infer.onnx"));
                    bool detOk = File.Exists(Path.Combine(md, "yolov8m.onnx")) || File.Exists(Path.Combine(md, "yolov8n.onnx"));
                    bool faceOk = File.Exists(Path.Combine(md, "animeface", "model.onnx"));
                    string clipLarge = Path.Combine(md, "chinese-clip-large", "image_encoder.onnx");
                    string clipBase = Path.Combine(md, "chinese-clip", "image_encoder.onnx");
                    string clip = File.Exists(clipLarge) ? "chinese-clip-large" : (File.Exists(clipBase) ? "chinese-clip" : null);
                    int cores = Environment.ProcessorCount;
                    long avail = GC.GetGCMemoryInfo().TotalAvailableMemoryBytes;
                    long availMb = avail > 0 ? avail / 1048576 : 0;
                    bool gpu = hasDml || hasCuda || hasTrt;
                    string autoEp = hasTrt ? "TensorRT" : (hasCuda ? "CUDA" : (hasDml ? "DirectML" : "CPU"));
                    // 报告「用户实际要求的设备」，而不是「本机有什么」。
                    // 之前只看可用列表：用户选 cpu 时仍显示 DirectML、选 npu 时显示 CPU，
                    // 面板与实际执行压根对不上（实测过）。
                    string requested = Providers.Requested;
                    string epName =
                        requested == "cpu" ? "CPU"
                        : requested == "gpu" ? (gpu ? autoEp : "GPU-unavailable")
                        : requested == "npu" ? (Providers.HasNpu ? "NPU" : "NPU-unavailable")
                        : autoEp;
                    // 本地识别可行性：OCR+检测必须有；没有 GPU 时至少要 8 线程才跑得动
                    bool localOk = ocrOk && detOk && (gpu || cores >= 8);
                    var reasons = new List<string>();
                    reasons.Add(gpu
                        ? epName + " 执行器可用 → 本地推理走 GPU（零 token）"
                        : "无 GPU 执行器，本地推理只走 CPU（" + cores + " 线程）");
                    if (!ocrOk) reasons.Add("OCR 模型缺失（ch_PP-OCRv4 det/rec）→ 文字识别不可用");
                    if (!detOk) reasons.Add("检测模型缺失（yolov8m / yolov8n）→ 物体检测不可用");
                    if (clip == null) reasons.Add("CLIP 模型缺失 → 场景与角色识别不可用");
                    if (!gpu && cores < 8) reasons.Add("CPU 线程数 < 8 且无 GPU → 本地逐帧识别过慢，建议走视觉直传");
                    if (localOk) reasons.Add("视觉直传每张图约 590 token（1260×788，42px 对齐后）");
                    return new
                    {
                        recommended = localOk ? (gpu ? "hybrid" : "local") : "vision",
                        modes = new
                        {
                            local = new { ok = localOk, cost = "0 token", speed = gpu ? "GPU 16Hz 级" : "CPU 低帧" },
                            vision = new { ok = true, cost = "~590 token/张", speed = "取决于模型服务" },
                            hybrid = new { ok = localOk, cost = "~590 token/张 + 0", speed = "识别本地 + 原貌直传" },
                        },
                        env = new { providers = eps, gpu, backend = PaddleOcr.Backend, requested = Providers.Requested, epName, npuOk = Providers.HasNpu, winml = Providers.WinMlStatus, lastNpuError = Providers.LastNpuError, npuKnownBad = Providers.NpuKnownBad, npuMarker = Providers.NpuMarkerForDiag(), cores, availMemMB = availMb, session = Process.GetCurrentProcess().SessionId },
                        models = new { ocr = ocrOk, detect = detOk, face = faceOk, clip },
                        reasons,
                    };
                }
            case "region_pick":
                {
                    int timeout = req.TryGetProperty("timeoutMs", out var ptm) ? ptm.GetInt32() : 120000;
                    var r = RegionPicker.Pick(timeout);
                    return new { ok = r.Ok, cancelled = r.Cancelled, x = r.X, y = r.Y, w = r.W, h = r.H };
                }
            case "providers":
                return new
                {
                    available = Providers.Available,
                    ocr = PaddleOcr.Backend,
                    detect = YoloDetect.Backend,
                    clip = ClipScene.Backend,
                };
            case "scene":
                {
                    string path = req.TryGetProperty("path", out var psp) ? psp.GetString() : null;
                    byte[] buf; int w, h;
                    if (!string.IsNullOrEmpty(path)) { var (b, ww, hh) = ImageFile.Load(path); buf = b; w = ww; h = hh; }
                    else { int sw = Gdi.ScreenW(), sh = Gdi.ScreenH(); (buf, w, h) = Gdi.CaptureOwn(0, 0, sw, sh); }
                    int topK = req.TryGetProperty("topK", out var ptk) ? ptk.GetInt32() : 5;
                    var res = ClipScene.Run(buf, w, h, topK);
                    res["rect"] = new { x = 0, y = 0, w, h };
                    return res;
                }
            case "detect":
                {
                    string path = req.TryGetProperty("path", out var pdp) ? pdp.GetString() : null;
                    byte[] buf; int w, h;
                    if (!string.IsNullOrEmpty(path)) { var (b, ww, hh) = ImageFile.Load(path); buf = b; w = ww; h = hh; }
                    else { int sw = Gdi.ScreenW(), sh = Gdi.ScreenH(); (buf, w, h) = Gdi.CaptureOwn(0, 0, sw, sh); }
                    bool accurate = req.TryGetProperty("model", out var pmd) && (pmd.GetString() == "m" || pmd.GetString() == "l" || pmd.GetString() == "x");
                    var res = YoloDetect.Run(buf, w, h, accurate);
                    res["rect"] = new { x = 0, y = 0, w, h };
                    if (res.TryGetValue("items", out var div) && div is List<Dictionary<string, object>> dl)
                    {
                        foreach (var it in dl)
                        {
                            if (Convert.ToString(it["label"]) != "person") continue;
                            try
                            {
                                var emb = ClipScene.Embed(buf, w, h, Convert.ToInt32(it["x"]), Convert.ToInt32(it["y"]), Convert.ToInt32(it["w"]), Convert.ToInt32(it["h"]));
                                if (emb == null) continue;
                                var (nm, sc, uid) = CharId.MatchOrUnknown(emb);
                                if (nm != null) { it["identity"] = nm; it["identityScore"] = Math.Round(sc, 3); it["identityNote"] = CharId.NoteOf(nm); }
                                else if (uid != null) { it["unknownId"] = uid; it["unknownScore"] = Math.Round(sc, 3); }
                            }
                            catch { }
                        }
                    }
                    return res;
                }
            case "infer_start":
                {
                    int boxes = req.TryGetProperty("maxBoxes", out var pb) ? pb.GetInt32() : 60;
                    bool withObjects = req.TryGetProperty("objects", out var pobj) && pobj.GetBoolean();
                    bool withScene = req.TryGetProperty("scene", out var psc) && psc.GetBoolean();
                    bool accurate = req.TryGetProperty("accurate", out var pac) && pac.GetBoolean();
                    bool withFaces = req.TryGetProperty("animeface", out var paf) && paf.GetBoolean();
                    int sceneEvery = req.TryGetProperty("sceneEvery", out var pse) ? pse.GetInt32() : 8;
                    int faceEvery = req.TryGetProperty("faceEvery", out var pfe) ? pfe.GetInt32() : 4;
                    bool fullRate = req.TryGetProperty("fullRate", out var pfr) && pfr.GetBoolean();
                    Infer.SetFullRate(fullRate);
                    Infer.Start(boxes, withObjects, withScene, accurate, withFaces, sceneEvery, faceEvery);
                    return new { running = true, maxBoxes = boxes, objects = withObjects, scene = withScene, accurate = accurate, animeface = withFaces, sceneEvery, faceEvery, fullRate };
                }
            case "infer_stop":
                {
                    Infer.Stop();
                    bool keepOv = req.TryGetProperty("keepOverlay", out var pko) && pko.GetBoolean();
                    if (!keepOv && !Watch.IsWatching) Overlay.Close();
                    return new { running = false, overlayClosed = !keepOv && !Overlay.IsOpen };
                }
            case "infer_status":
                {
                    int limit = req.TryGetProperty("limit", out var pli) ? pli.GetInt32() : 10;
                    return Infer.Status(limit);
                }
            case "interpret_start":
                {
                    int ms = req.TryGetProperty("intervalMs", out var pim) ? pim.GetInt32() : 800;
                    Rectangle? rr = null;
                    if (req.TryGetProperty("x", out var ix) && req.TryGetProperty("y", out var iy) &&
                        req.TryGetProperty("w", out var iw) && req.TryGetProperty("h", out var ih))
                        rr = new Rectangle(ix.GetInt32(), iy.GetInt32(), iw.GetInt32(), ih.GetInt32());
                    Interpret.Start(ms, rr);
                    return new { running = true, intervalMs = ms, region = rr.HasValue ? new { x = rr.Value.X, y = rr.Value.Y, w = rr.Value.Width, h = rr.Value.Height } : (object)null };
                }
            case "interpret_stop":
                {
                    Interpret.Stop();
                    bool keepOv2 = req.TryGetProperty("keepOverlay", out var pko2) && pko2.GetBoolean();
                    if (!keepOv2 && !Watch.IsWatching) Overlay.Close();
                    return new { running = false, overlayClosed = !keepOv2 && !Overlay.IsOpen };
                }
            case "interpret_status":
                {
                    int limit = req.TryGetProperty("limit", out var plm) ? plm.GetInt32() : 20;
                    return Interpret.Status(limit);
                }
            case "watch_focus":
                {
                    if (req.TryGetProperty("clear", out var cl) && cl.GetBoolean())
                    {
                        Watch.SetFocus(Rectangle.Empty);
                        return new { focus = "cleared" };
                    }
                    int fx = req.GetProperty("x").GetInt32(), fy = req.GetProperty("y").GetInt32();
                    int fw = req.GetProperty("w").GetInt32(), fh = req.GetProperty("h").GetInt32();
                    Watch.SetFocus(new Rectangle(fx, fy, fw, fh));
                    return new { focus = new { x = fx, y = fy, w = fw, h = fh } };
                }
            case "watch_snapshot": return Watch.Snapshot();
            case "shutdown":
                try { Infer.Stop(); Interpret.Stop(); Watch.Stop(); Overlay.Close(); } catch { }
                return new { bye = true };

            default: throw new Exception("UNKNOWN_CMD: " + cmd);
        }
    }


    /// <summary>在画布上烧帧号（3×5 点阵，白底黑字），让 AI 看图能对上 cells 时间戳。</summary>
    static void DrawIndex(byte[] canvas, int cw, int ch, int x0, int y0, int num, int scale)
    {
        // 3×5 点阵字模：bit0..bit14，行优先
        int[] glyph = new int[10] {
            0x7B6F, 0x2492, 0x79E7, 0x79E7, 0x4F5B, 0x79CF, 0x79EF, 0x2492, 0x79E7, 0x79E7
        };
        int g = num >= 0 && num <= 9 ? glyph[num] : 0;
        int w = 3 * scale, ht = 5 * scale, pad = scale * 2;
        // 白底
        for (int y = y0 - pad; y < y0 + ht + pad; y++)
        {
            if (y < 0 || y >= ch) continue;
            for (int x = x0 - pad; x < x0 + w + pad; x++)
            {
                if (x < 0 || x >= cw) continue;
                int o = (y * cw + x) * 4;
                canvas[o] = 245; canvas[o + 1] = 245; canvas[o + 2] = 245; canvas[o + 3] = 255;
            }
        }
        // 黑点
        for (int gy = 0; gy < 5; gy++)
        {
            for (int gx = 0; gx < 3; gx++)
            {
                int bit = gy * 3 + gx;
                if (((g >> bit) & 1) == 0) continue;
                for (int sy = 0; sy < scale; sy++)
                {
                    int y = y0 + gy * scale + sy;
                    if (y < 0 || y >= ch) continue;
                    for (int sx = 0; sx < scale; sx++)
                    {
                        int x = x0 + gx * scale + sx;
                        if (x < 0 || x >= cw) continue;
                        int o = (y * cw + x) * 4;
                        canvas[o] = 20; canvas[o + 1] = 20; canvas[o + 2] = 20; canvas[o + 3] = 255;
                    }
                }
            }
        }
    }

    static void Main(string[] args)
    {
        try { if (!OperatingSystem.IsWindows()) throw new Exception("windows only"); } catch { }
        // stdio JSON 行协议强制 UTF-8（客户端可能是 Node(UTF-8) 或 PowerShell(GBK) 编码写入；须在 SessionBridge 重定向前设置）
        try { Console.InputEncoding = Encoding.UTF8; Console.OutputEncoding = Encoding.UTF8; } catch { }
        if (SessionBridge.TryBridgeIfSession0(args, out int bridgeCode))
        {
            Environment.Exit(bridgeCode);
            return;
        }
        Gdi.EnablePerMonitorDpi();
        var ht = new Thread(HotkeyThread) { IsBackground = true };
        ht.Start();
        // 后台预热 PaddleOCR 模型（DirectML/CPU 加载 ~1.6s），避免首次 ocr 调用冷启动
        // 全模型后台预热：让「第一次识别」也落在 2s 预算内（否则首次 scan 会撞冷启动 6~8s）。
        try { Win.timeBeginPeriod(1); } catch { }   // 1ms 定时精度：60fps 采集的前提
        var warm = new Thread(() =>
        {
            // Session0 说明没能桥接到用户桌面：这时跑全模型既看不见画面，又白占 ~2GB 内存，直接跳过。
            if (SessionBridge.DegradedToSession0)
            {
                WarmState.Done = true;
                WarmState.Warming = false;
                return;
            }
            WarmState.Warming = true;
            var sw = Stopwatch.StartNew();
            try { PaddleOcr.Warmup(); } catch { }
            WarmState.OcrMs = sw.ElapsedMilliseconds; sw.Restart();
            try { YoloDetect.Warmup(); } catch { }
            WarmState.YoloMs = sw.ElapsedMilliseconds; sw.Restart();
            try { AnimeFaceDetect.Warmup(); } catch { }
            WarmState.FaceMs = sw.ElapsedMilliseconds; sw.Restart();
            try { ClipScene.Warmup(); } catch { }
            WarmState.ClipMs = sw.ElapsedMilliseconds;
            sw.Restart();
            // 命令级预热：把每条识别路径的首次 JIT / 输入尺寸重建 / 内存分配都提前吃掉，
            // 否则"第一次 scan / locate"仍会超 2s（实测 1.7~5.5s），第二次才 100~400ms。
            try
            {
                int sw2 = Gdi.ScreenW(), sh2 = Gdi.ScreenH();
                var (buf, bw, bh) = Gdi.Capture(0, 0, sw2, sh2);
                try { Ocr.Run(buf, bw, bh, 1.0); } catch { }
                try { Ocr.Run(buf, bw, bh, 0.7); } catch { }
                try { YoloDetect.Run(buf, bw, bh, false); } catch { }
                try { AnimeFaceDetect.Run(buf, bw, bh); } catch { }
                try { ClipScene.Run(buf, bw, bh, 3); } catch { }
                var (buf2, bw2, bh2) = Gdi.Capture(0, 0, Math.Min(1200, sw2), Math.Min(800, sh2));
                try { Ocr.Run(buf2, bw2, bh2, 1.0); } catch { }
                try { Uia.Run(0); } catch { }
            }
            catch { }
            WarmState.CommandMs = sw.ElapsedMilliseconds;
            WarmState.Warming = false;
            WarmState.Done = true;
        }) { IsBackground = true };
        warm.Start();
        Event("ready");

        string line;
        long lastNumericId = 0;
        while (true)
        {
            // ReadLine 必须在 try 里：父进程（DSH）关闭 stdin 时它会抛
            // IOException 包装的 SocketException(10054「远程主机强迫关闭了一个现有的连接」)。
            // 之前这行在 try 之外，管道一断就变成未捕获异常 → 0xe0434352 崩溃
            // （2026-11-06 事件日志 22:02:41 / 22:09:03 / 22:15:44 连续三次）。
            // 管道关闭是正常收场信号，安静退出即可。
            try
            {
                line = Console.In.ReadLine();
            }
            catch (Exception)
            {
                break;
            }

            if (line == null) break;   // stdin 正常 EOF
            if (string.IsNullOrWhiteSpace(line)) continue;
            long id = 0;
            try
            {
                using var doc = JsonDocument.Parse(line);
                var root = doc.RootElement;
                if (root.TryGetProperty("id", out var ie))
                {
                    if (ie.ValueKind == JsonValueKind.Number) { id = ie.GetInt64(); lastNumericId = id; }
                    else { id = ++lastNumericId; }
                }
                string cmd = root.GetProperty("cmd").GetString();
                object data = Run(cmd, root);
                WriteLine(JsonSerializer.Serialize(new Dictionary<string, object> { { "id", id }, { "ok", true }, { "data", data } }));
                if (cmd == "shutdown") break;
            }
            catch (Exception e)
            {
                WriteLine(JsonSerializer.Serialize(new Dictionary<string, object> { { "id", id }, { "ok", false }, { "error", e.Message } }));
            }
        }
        Win.UnregisterHotKey(IntPtr.Zero, HOTKEY_ID);
    }
}

/// <summary>
/// 识别层：位图 → 笔路（纯窗口内坐标，不做任何屏幕换算）。
/// 拆成独立类就是为了和"坐标换算"分开——识别只管"形状长什么样"，
/// 坐标只管"画到哪"。两件事分开写，才不会互相污染。
/// </summary>
static class Trace
{
    /// <summary>Zhang-Suen 细化：把粗笔画压成 1px 骨架。</summary>
    public static void Thin(bool[,] img, int w, int h)
    {
        bool changed = true;
        int guard = 0;
        while (changed && guard++ < 60)
        {
            changed = false;
            for (int pass = 0; pass < 2; pass++)
            {
                var del = new List<int>();
                for (int y = 1; y < h - 1; y++)
                {
                    for (int x = 1; x < w - 1; x++)
                    {
                        if (!img[x, y]) continue;
                        bool p2 = img[x, y - 1], p3 = img[x + 1, y - 1], p4 = img[x + 1, y], p5 = img[x + 1, y + 1];
                        bool p6 = img[x, y + 1], p7 = img[x - 1, y + 1], p8 = img[x - 1, y], p9 = img[x - 1, y - 1];
                        int b = (p2 ? 1 : 0) + (p3 ? 1 : 0) + (p4 ? 1 : 0) + (p5 ? 1 : 0) + (p6 ? 1 : 0) + (p7 ? 1 : 0) + (p8 ? 1 : 0) + (p9 ? 1 : 0);
                        if (b < 2 || b > 6) continue;
                        int a = 0;
                        if (!p2 && p3) a++; if (!p3 && p4) a++; if (!p4 && p5) a++; if (!p5 && p6) a++;
                        if (!p6 && p7) a++; if (!p7 && p8) a++; if (!p8 && p9) a++; if (!p9 && p2) a++;
                        if (a != 1) continue;
                        if (pass == 0) { if ((p2 && p4 && p6) || (p4 && p6 && p8)) continue; }
                        else { if ((p2 && p4 && p8) || (p2 && p6 && p8)) continue; }
                        del.Add(y * w + x);
                    }
                }
                foreach (var idx in del) { img[idx % w, idx / w] = false; changed = true; }
            }
        }
    }

    /// <summary>
    /// 多路径抽取：把骨架的所有分支都提出来（每条一笔）。
    /// 单路径只能覆盖 34%（实测 G 谱号），因为螺旋各圈在交叉点分叉；
    /// 多路径把每条分支都走一遍，才能完整复制复杂图形。
    /// </summary>
    public static List<List<(int x, int y)>> Paths(bool[,] img, int w, int h)
    {
        int Count(int x, int y)
        {
            int c = 0;
            for (int dy = -1; dy <= 1; dy++)
                for (int dx = -1; dx <= 1; dx++)
                {
                    if (dx == 0 && dy == 0) continue;
                    int nx = x + dx, ny = y + dy;
                    if (nx >= 0 && ny >= 0 && nx < w && ny < h && img[nx, ny]) c++;
                }
            return c;
        }

        var seen = new bool[w, h];
        var result = new List<List<(int x, int y)>>();
        while (true)
        {
            (int x, int y) start = (-1, -1);
            // 先走端点（分支的起点），保证每条分支都被单独提出来
            for (int y = 0; y < h && start.x < 0; y++)
                for (int x = 0; x < w; x++)
                    if (img[x, y] && !seen[x, y] && Count(x, y) == 1) { start = (x, y); break; }
            // 剩下的闭环：任取未访问点
            if (start.x < 0)
                for (int y = 0; y < h && start.x < 0; y++)
                    for (int x = 0; x < w; x++)
                        if (img[x, y] && !seen[x, y]) { start = (x, y); break; }
            if (start.x < 0) break;

            var path = WalkFrom(img, seen, w, h, start);
            if (path.Count >= 3) result.Add(path);
        }
        return result;
    }

    /// <summary>从起点沿未访问的骨架走一条分支，走过的点标记到 seen（全局）。</summary>
    static List<(int x, int y)> WalkFrom(bool[,] img, bool[,] seen, int w, int h, (int x, int y) start)
    {
        var path = new List<(int x, int y)> { start };
        seen[start.x, start.y] = true;
        var cur = start;
        int pdx = 0, pdy = 0;
        while (true)
        {
            (int x, int y) best = (-1, -1);
            int bestScore = int.MinValue;
            for (int dy = -1; dy <= 1; dy++)
                for (int dx = -1; dx <= 1; dx++)
                {
                    if (dx == 0 && dy == 0) continue;
                    int nx = cur.x + dx, ny = cur.y + dy;
                    if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
                    if (!img[nx, ny] || seen[nx, ny]) continue;
                    int score = dx * pdx + dy * pdy;
                    if (score > bestScore) { bestScore = score; best = (nx, ny); }
                }
            if (best.x < 0) break;
            seen[best.x, best.y] = true;
            pdx = best.x - cur.x; pdy = best.y - cur.y;
            cur = best;
            path.Add(cur);
        }
        return path;
    }

    /// <summary>路径追踪：遍历所有端点各走一遍，取最长的那条。</summary>
    public static List<(int x, int y)> Path(bool[,] img, int w, int h)
    {
        int Count(int x, int y)
        {
            int c = 0;
            for (int dy = -1; dy <= 1; dy++)
                for (int dx = -1; dx <= 1; dx++)
                {
                    if (dx == 0 && dy == 0) continue;
                    int nx = x + dx, ny = y + dy;
                    if (nx >= 0 && ny >= 0 && nx < w && ny < h && img[nx, ny]) c++;
                }
            return c;
        }

        var endpoints = new List<(int x, int y)>();
        (int x, int y) anyInk = (-1, -1);
        for (int y = 0; y < h; y++)
            for (int x = 0; x < w; x++)
            {
                if (!img[x, y]) continue;
                if (anyInk.x < 0) anyInk = (x, y);
                if (Count(x, y) == 1) endpoints.Add((x, y));
            }
        if (anyInk.x < 0) return new List<(int x, int y)>();
        if (endpoints.Count == 0) endpoints.Add(anyInk);   // 纯闭环

        List<(int x, int y)> best = null;
        foreach (var ep in endpoints)
        {
            var walk = Walk(img, w, h, ep, Count);
            if (best == null || walk.Count > best.Count) best = walk;
        }
        return best ?? new List<(int x, int y)>();
    }

    /// <summary>从指定起点贪心走骨架，方向连续优先（减少锯齿）。</summary>
    static List<(int x, int y)> Walk(bool[,] img, int w, int h, (int x, int y) start, Func<int, int, int> Count)
    {
        var result = new List<(int x, int y)> { start };
        var seen = new bool[w, h];
        seen[start.x, start.y] = true;
        var cur = start;
        int pdx = 0, pdy = 0;
        while (true)
        {
            (int x, int y) best = (-1, -1);
            int bestScore = int.MinValue;
            for (int dy = -1; dy <= 1; dy++)
                for (int dx = -1; dx <= 1; dx++)
                {
                    if (dx == 0 && dy == 0) continue;
                    int nx = cur.x + dx, ny = cur.y + dy;
                    if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
                    if (!img[nx, ny] || seen[nx, ny]) continue;
                    int score = dx * pdx + dy * pdy;
                    if (score > bestScore) { bestScore = score; best = (nx, ny); }
                }
            if (best.x < 0) break;
            seen[best.x, best.y] = true;
            pdx = best.x - cur.x; pdy = best.y - cur.y;
            cur = best;
            result.Add(cur);
        }
        return result;
    }
}
