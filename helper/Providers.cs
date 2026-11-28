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
                // 只有装了 OpenVINO / QNN 的 onnxruntime 包才有这些 EP
                if (avail.Any(a => a.Contains("OpenVINO"))) candidates.Add("openvino");
                if (avail.Any(a => a.Contains("QNN"))) candidates.Add("qnn");
                if (candidates.Count == 0)
                {
                    throw new Exception(
                        "请求 NPU 推理，但当前 onnxruntime 包不含 NPU 执行器（可用: " + Describe() + "）。" +
                        "需要换 Microsoft.ML.OnnxRuntime.OpenVino 或 .Qnn 包并重编 helper。");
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
                            opts.AppendExecutionProvider_DML(0);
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
            throw new Exception("无法创建推理会话（无可用 EP）: " + modelPath + " | requested=" + want);
        }
    }
}
