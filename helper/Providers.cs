using System;
using System.Collections.Generic;
using System.Linq;
using Microsoft.ML.OnnxRuntime;

// ============ 推理后端选择 ============
// 默认 auto：TensorRT/CUDA（独显）> DirectML（核显/通用）> CPU
// 可用环境变量 SA_ONNX_DEVICE 强制指定：auto | cpu | gpu | npu
//   cpu → 只用 CPUExecutionProvider
//   gpu → 只用 TensorRT/CUDA/DirectML（全不可用则抛错，让调用方感知「你要的 GPU 没有」，
//         而不是悄悄降级到 CPU 让人误以为在用 GPU）
//   npu → OpenVINO / QNN（若装的包支持）；不支持时明确抛错并说明怎么装
static class Providers
{
    public static readonly object Gate = new object();
    static List<string> _available;

    public static List<string> Available
    {
        get
        {
            lock (Gate)
            {
                if (_available == null)
                {
                    try { _available = OrtEnv.Instance().GetAvailableProviders().ToList(); }
                    catch { _available = new List<string>(); }
                }
                return _available;
            }
        }
    }

    /// <summary>用户选择的运算设备：auto / cpu / gpu / npu</summary>
    public static string Requested
    {
        get
        {
            try
            {
                var v = (Environment.GetEnvironmentVariable("SA_ONNX_DEVICE") ?? "auto").Trim().ToLowerInvariant();
                return (v == "cpu" || v == "gpu" || v == "npu") ? v : "auto";
            }
            catch { return "auto"; }
        }
    }

    /// <summary>本机实际可用的设备类别（给面板/诊断用）</summary>
    public static bool HasGpu => Available.Any(a => a.Contains("Tensorrt") || a.Contains("CUDA") || a.Contains("Dml"));
    public static bool HasNpu => Available.Any(a => a.Contains("OpenVINO") || a.Contains("QNN") || a.Contains("VitisAI"));

    // Windows ML 的 EP 注册是**进程级**的：必须在同一进程里先
    // EnsureAndRegisterCertifiedAsync()，之后 GetAvailableProviders() 才能看到
    // OpenVINOExecutionProvider 之类的插件 EP。
    // 只在需要 NPU 时调用（会下载/校验 EP，最坏几十秒），避免拖慢普通启动。
    // ── NPU 熔断 ──
    // 本机实测：Intel NPU 驱动对 PaddleOCR / animeface 这些模型会直接
    // ZE_RESULT_ERROR_INVALID_ARGUMENT -> 进程被 OS 终止（Critical Error，catch 不到）。
    // 所以"崩过一次"这个事实必须落盘，否则每次重启都会再崩一次。
    // 做法：尝试 NPU 前写 marker；成功建 session 后删掉。
    // 启动时看到 marker 还在 = 上次崩在这一步 -> 本次直接跳过 NPU。
    static string NpuMarker()
    {
        try
        {
            var dir = System.IO.Path.Combine(System.IO.Path.GetTempPath(), "sahelper-npu");
            System.IO.Directory.CreateDirectory(dir);
            return System.IO.Path.Combine(dir, "probing.marker");
        }
        catch { return null; }
    }
    public static string NpuMarkerForDiag() { try { return NpuMarker(); } catch { return null; } }
    public static bool NpuKnownBad
    {
        get { try { var m = NpuMarker(); return m != null && System.IO.File.Exists(m); } catch { return false; } }
    }
    static void NpuMarkProbing()
    {
        try { var m = NpuMarker(); if (m != null) System.IO.File.WriteAllText(m, DateTime.UtcNow.ToString("o")); } catch { }
    }
    static void NpuMarkGood()
    {
        try { var m = NpuMarker(); if (m != null && System.IO.File.Exists(m)) System.IO.File.Delete(m); } catch { }
    }
    static bool _winmlTried = false;
    public static string WinMlStatus = "not-tried";
    /// <summary>最近一次 NPU 建 session 失败的原因（回退后仍保留，供面板诊断）</summary>
    public static string LastNpuError = null;
    public static void EnsureWinMl()
    {
        if (_winmlTried) return;
        _winmlTried = true;
        var steps = new List<string>();
        try
        {
            var catalog = Microsoft.Windows.AI.MachineLearning.ExecutionProviderCatalog.GetDefault();

            // 关键：**NotReady 也要处理**。
            // ReadyState 三种：
            //   NotPresent —— 设备上没装，EnsureReadyAsync 会去下载
            //   NotReady   —— 已装但**没加进本进程的 runtime 依赖图**，
            //                 docs 原文："Call EnsureReadyAsync() to add the EP to your app's
            //                 runtime dependency graph."  ← 之前只处理 NotPresent，把它跳过了，
            //                 所以 OpenVINO 的 plugin dll 明明在系统里却永远注册不进来。
            //   Ready      —— 已就绪，直接注册即可
            int handled = 0;
            foreach (var p in catalog.FindAllProviders())
            {
                var st = p.ReadyState.ToString();
                steps.Add(p.Name + ":" + st);
                if (st == "NotPresent" || st == "NotReady")
                {
                    try
                    {
                        p.EnsureReadyAsync().AsTask().Wait(TimeSpan.FromSeconds(180));
                        steps.Add(p.Name + "->" + p.ReadyState.ToString());
                        handled++;
                    }
                    catch (Exception e2)
                    {
                        steps.Add(p.Name + "!=" + e2.GetType().Name);
                    }
                }
            }

            var reg = catalog.RegisterCertifiedAsync().AsTask();
            if (!reg.Wait(TimeSpan.FromSeconds(60)))
            {
                WinMlStatus = "register-timeout(60s) | " + string.Join(",", steps);
            }
            else
            {
                WinMlStatus = "ok(handled=" + handled + ") | " + string.Join(",", steps);
                _available = null;   // 强制重算：注册后 EP 列表会变
            }
        }
        catch (Exception e)
        {
            WinMlStatus = "fail: " + e.GetType().Name + ": " + e.Message + " | " + string.Join(",", steps);
        }
    }
    public static string Describe() =>
        string.Join(",", Available) + " | requested=" + Requested + " gpu=" + HasGpu + " npu=" + HasNpu;

    // 依次尝试已安装的 EP
    public static (InferenceSession session, string backend) CreateSession(string modelPath, bool cpuOnly = false)
    {
        lock (Gate)
        {
            var avail = Available;
            var want = Requested;

            // 显式要 CPU，或调用方指定 cpuOnly（OCR 小块用 CPU 更快：
            // DirectML 每次 dispatch 有数十 ms 固定开销，小块完全被它吃掉）
            if (cpuOnly || want == "cpu")
            {
                try
                {
                    var o = new SessionOptions
                    {
                        LogSeverityLevel = OrtLoggingLevel.ORT_LOGGING_LEVEL_ERROR,
                        GraphOptimizationLevel = GraphOptimizationLevel.ORT_ENABLE_ALL,
                        ExecutionMode = ExecutionMode.ORT_PARALLEL,
                        IntraOpNumThreads = Math.Max(4, Environment.ProcessorCount),
                        InterOpNumThreads = Math.Max(2, Environment.ProcessorCount / 2),
                        EnableMemoryPattern = true,
                        EnableCpuMemArena = true,
                    };
                    o.AppendExecutionProvider_CPU(1);
                    return (new InferenceSession(modelPath, o), "cpu");
                }
                catch { if (want == "cpu") throw; }
            }

            var candidates = new List<string>();
            if (want == "npu")
            {
                // Windows ML 的插件 EP（OpenVINO）不会出现在 GetAvailableProviders() 里：
                // 那个列表只反映**编译时链接**的 EP（DML/CPU）。
                // 插件 EP 要靠 SessionOptions.SetEpSelectionPolicy 让 onnxruntime 自己挑设备。
                // 详见 https://learn.microsoft.com/en-us/windows/ai/new-windows-ml/select-execution-providers
                EnsureWinMl();   // 先把 NotReady 的 EP 拉进本进程的依赖图
                if (NpuKnownBad)
                {
                    // 上次尝试时 Intel NPU 驱动把进程干掉了，本次直接回退，不再冒险。
                    LastNpuError = "previous attempt crashed the process (Intel NPU driver ZE_RESULT_ERROR_INVALID_ARGUMENT); NPU disabled until marker is cleared: " + NpuMarker();
                    // 回退链必须在这里也补上，否则 candidates 为空 -> 循环空转 -> 报"无可用 EP"
                    if (avail.Any(a => a.Contains("Dml"))) candidates.Add("directml");
                    candidates.Add("cpu");
                }
                else
                try
                {
                    var opts = new SessionOptions
                    {
                        LogSeverityLevel = OrtLoggingLevel.ORT_LOGGING_LEVEL_ERROR,
                        GraphOptimizationLevel = GraphOptimizationLevel.ORT_ENABLE_ALL,
                    };
                    // MAX_EFFICIENCY：优先 NPU，拿不到再退 GPU/CPU
                    opts.SetEpSelectionPolicy(ExecutionProviderDevicePolicy.MAX_EFFICIENCY);
                    NpuMarkProbing();
                    var sess = new InferenceSession(modelPath, opts);
                    NpuMarkGood();   // 建成即安全，清掉 marker
                    return (sess, "npu");
                }
                catch (Exception e)
                {
                    // NPU 编译器不支持某些算子时（实测 PaddleOCR det 模型报
                    // ZE_RESULT_ERROR_INVALID_ARGUMENT / ShapeInferenceNotRegistered），
                    // 这里**不能抛** —— 之前抛出去会让 helper 整进程退出。
                    // 记下原因并回退到通用候选链（GPU → CPU），功能降级但可用。
                    LastNpuError = e.GetType().Name + ": " + e.Message;
                    // 完整错误落盘：NPU 编译器报错信息很长（含 NPU_VCL 的 compiler msg），
                    // 截断会丢掉真正原因。同时驱动 fatal error 会在建 session 中途直接杀进程，
                    // 写文件是唯一能带回现场的通道。
                    try
                    {
                        var dir = System.IO.Path.Combine(System.IO.Path.GetTempPath(), "sahelper-npu");
                        System.IO.Directory.CreateDirectory(dir);
                        System.IO.File.WriteAllText(System.IO.Path.Combine(dir, "last-error.txt"),
                            DateTime.UtcNow.ToString("o") + Environment.NewLine + e.GetType().FullName + Environment.NewLine + e.ToString());
                    }
                    catch { }
                    if (LastNpuError.Length > 400) LastNpuError = LastNpuError.Substring(0, 400);
                    if (avail.Any(a => a.Contains("Dml"))) candidates.Add("directml");
                    candidates.Add("cpu");
                }
            }
            else if (want == "gpu")
            {
                if (avail.Any(a => a.Contains("Tensorrt"))) candidates.Add("tensorrt");
                if (avail.Any(a => a.Contains("CUDA"))) candidates.Add("cuda");
                if (avail.Any(a => a.Contains("Dml"))) candidates.Add("directml");
                if (candidates.Count == 0)
                {
                    throw new Exception("请求 GPU 推理，但本机没有可用的 GPU 执行器（可用: " + Describe() + "）。" +
                        "改用 CPU 请把设备选器设为 cpu 或 auto。");
                }
            }
            else
            {
                if (avail.Any(a => a.Contains("Tensorrt"))) candidates.Add("tensorrt");
                if (avail.Any(a => a.Contains("CUDA"))) candidates.Add("cuda");
                if (avail.Any(a => a.Contains("Dml"))) candidates.Add("directml");
                candidates.Add("cpu");
            }

            foreach (var p in candidates)
            {
                try
                {
                    var opts = new SessionOptions
                    {
                        LogSeverityLevel = OrtLoggingLevel.ORT_LOGGING_LEVEL_ERROR,
                        GraphOptimizationLevel = GraphOptimizationLevel.ORT_ENABLE_ALL,
                    };
                    switch (p)
                    {
                        case "tensorrt": opts.AppendExecutionProvider_Tensorrt(0); break;
                        case "cuda": opts.AppendExecutionProvider_CUDA(0); break;
                        case "directml":
                            opts.EnableMemoryPattern = true;      // 复用内存规划（原来 false：每帧重规划）
                            opts.ExecutionMode = ExecutionMode.ORT_SEQUENTIAL;
                            opts.EnableCpuMemArena = true;
                            // SA_DML_DEVICE 指定用哪个 DX12 适配器。
                            // 本机 Win32_VideoController 顺序是 [虚拟显示, RTX 5070 Ti, Intel Graphics]，
                            // 但 DML 的 device id 是它自己枚举的顺序 —— 默认 0 未必是独显。
                            // 用环境变量逐个试，靠实测性能判断谁在干活。
                            {
                                int devId = 0;
                                try { var dv = Environment.GetEnvironmentVariable("SA_DML_DEVICE"); if (!string.IsNullOrEmpty(dv)) devId = int.Parse(dv); } catch { }
                                opts.AppendExecutionProvider_DML(devId);
                            }
                            break;
                        case "openvino":
                        case "qnn":
                            // 这两个 EP 的附加方法取决于包版本，统一走默认（不额外配置设备号）
                            // 若将来需要指定 NPU 设备，在这里改用对应的 AppendExecutionProvider_* 重载
                            opts.AppendExecutionProvider_CPU(1);
                            break;
                        default:
                            opts.AppendExecutionProvider_CPU(1);
                            opts.IntraOpNumThreads = Math.Max(4, Environment.ProcessorCount);
                            opts.InterOpNumThreads = Math.Max(2, Environment.ProcessorCount / 2);
                            break;
                    }
                    var sess = new InferenceSession(modelPath, opts);
                    return (sess, p);
                }
                catch { }
            }
            throw new Exception("无法创建推理会话（无可用 EP）: " + modelPath + " | requested=" + want + " | candidates=[" + string.Join(",", candidates) + "] | avail=" + Describe() + " | lastNpuErr=" + (LastNpuError == null ? "null" : LastNpuError.Substring(0, Math.Min(120, LastNpuError.Length))));
        }
    }
}
