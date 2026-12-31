using System.Diagnostics;
using System.Text;
using LyricStage.SmtcBridge;
using Windows.Media.Control;

namespace LyricStage.SmtcBridge;

internal sealed class Options
{
    internal bool Once;
    internal int IntervalMs = Program.DefaultIntervalMs;
    internal bool ArtEnabled = true;
    internal bool WindowsEnabled = true;
    internal bool MemoryEnabled = true;
    internal bool ShowHelp;
    internal bool ShowVersion;

    internal static Options Parse(string[] args)
    {
        var options = new Options();
        for (var i = 0; i < args.Length; i++)
        {
            var arg = args[i];
            switch (arg)
            {
                case "--once":
                    options.Once = true;
                    break;
                case "--no-art":
                    options.ArtEnabled = false;
                    break;
                case "--no-windows":
                    options.WindowsEnabled = false;
                    break;
                case "--no-memory":
                    options.MemoryEnabled = false;
                    break;
                case "--help":
                case "-h":
                case "/?":
                    options.ShowHelp = true;
                    break;
                case "--version":
                    options.ShowVersion = true;
                    break;
                case "--interval":
                    if (i + 1 < args.Length && int.TryParse(args[i + 1], out var parsedNext))
                    {
                        options.IntervalMs = ClampInterval(parsedNext);
                        i++;
                    }
                    break;
                default:
                    if (arg.StartsWith("--interval=", StringComparison.Ordinal) &&
                        int.TryParse(arg["--interval=".Length..], out var parsed))
                    {
                        options.IntervalMs = ClampInterval(parsed);
                    }
                    break;
            }
        }
        return options;
    }

    private static int ClampInterval(int value)
    {
        if (value < 100) return 100;
        if (value > 5000) return 5000;
        return value;
    }
}

internal static class Program
{
    internal const string Version = "1.0.0";
    internal const int DefaultIntervalMs = 400;

    private static StreamWriter? _stdout;
    private static StreamWriter? _stderr;

    private static void WriteStderr(string message)
    {
        try
        {
            _stderr?.WriteLine("[SmtcBridge " + DateTime.Now.ToString("HH:mm:ss.fff") + "] " + message);
        }
        catch
        {
            // ignore broken stderr
        }
    }

    private static bool WriteStdout(string line)
    {
        try
        {
            _stdout?.WriteLine(line);
            return true;
        }
        catch
        {
            return false;
        }
    }

    private static void EmitFatal(string code, string message)
    {
        WriteStderr(message);
        WriteStdout(JsonOutput.Error(code, message, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()));
    }

    public static async Task<int> Main(string[] args)
    {
        try
        {
            Console.OutputEncoding = new UTF8Encoding(false);
        }
        catch
        {
            // Not fatal; stdout encoding may still be UTF-8 when redirected.
        }
        _stdout = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true };
        _stderr = new StreamWriter(Console.OpenStandardError(), new UTF8Encoding(false)) { AutoFlush = true };

        var options = Options.Parse(args);
        if (options.ShowHelp)
        {
            WriteStderr("LyricStage SMTC Bridge v" + Version);
            WriteStderr("用法: SmtcBridge.exe [--once] [--interval <ms>] [--no-art] [--no-windows] [--no-memory] [--version] [--help]");
            WriteStderr("  --once        输出一次快照 JSON 后退出（诊断用）");
            WriteStderr("  默认          常驻，按间隔向 stdout 输出 JSON Lines；stderr 输出日志");
            WriteStderr("  --interval    轮询间隔，默认 400ms（100–5000）");
            WriteStderr("  --no-art      不读取封面（降低延迟）");
            WriteStderr("  --no-windows  跳过窗口标题兜底枚举");
            WriteStderr("  --no-memory   跳过网易云只读内存时间轴探测（默认启用；失败自动降级）");
            return 0;
        }
        if (options.ShowVersion)
        {
            WriteStdout(JsonOutput.Info("version", Version, Version));
            return 0;
        }

        using var cts = new CancellationTokenSource();
        Console.CancelKeyPress += (_, e) =>
        {
            e.Cancel = true;
            try { cts.Cancel(); } catch { }
        };
        AppDomain.CurrentDomain.ProcessExit += (_, _) =>
        {
            try { cts.Cancel(); } catch { }
        };

        GlobalSystemMediaTransportControlsSessionManager manager;
        try
        {
            var operation = GlobalSystemMediaTransportControlsSessionManager.RequestAsync();
            manager = await operation.AsTask().WaitAsync(TimeSpan.FromSeconds(8));
        }
        catch (Exception ex)
        {
            var message = "无法访问 Windows 媒体会话（SMTC）：" + ex.GetType().Name + ": " + ex.Message;
            EmitFatal("SMTC_UNAVAILABLE", message);
            return 2;
        }

        var collector = new SmtcCollector(manager, options.ArtEnabled, options.MemoryEnabled, WriteStderr);

        if (options.Once)
        {
            try
            {
                var snapshot = await collector.CollectAsync(once: true, includeWindows: options.WindowsEnabled);
                if (!WriteStdout(JsonOutput.Snapshot(snapshot, once: true, Version))) return 1;
                return 0;
            }
            catch (Exception ex)
            {
                EmitFatal("ONCE_FAILED", "SMTC 快照采集失败：" + ex.GetType().Name + ": " + ex.Message);
                return 1;
            }
        }

        // Resident mode. The Node host keeps our stdin pipe open; EOF means the parent is gone
        // or asked us to stop, so exit cleanly instead of lingering as an orphan.
        if (Console.IsInputRedirected)
        {
            _ = Task.Run(async () =>
            {
                try
                {
                    while (await Console.In.ReadLineAsync() != null)
                    {
                        // Drain (we accept no commands; EOF is the stop signal).
                    }
                }
                catch
                {
                    // ignore
                }
                try { cts.Cancel(); } catch { }
            });
        }

        WriteStderr("SMTC 会话管理器已就绪，轮询间隔 " + options.IntervalMs + "ms" +
                    (options.ArtEnabled ? "" : "，封面已禁用") +
                    (options.WindowsEnabled ? "" : "，窗口兜底已禁用") +
                    (options.MemoryEnabled ? "" : "，网易云内存时间轴已禁用"));

        while (!cts.IsCancellationRequested)
        {
            var sw = Stopwatch.StartNew();
            try
            {
                var snapshot = await collector.CollectAsync(once: false, includeWindows: options.WindowsEnabled);
                if (!WriteStdout(JsonOutput.Snapshot(snapshot, once: false, Version)))
                {
                    WriteStderr("stdout 已关闭，退出");
                    break;
                }
            }
            catch (Exception ex)
            {
                WriteStderr("轮询失败（将继续重试）：" + ex.GetType().Name + ": " + ex.Message);
            }

            var remaining = options.IntervalMs - (int)sw.ElapsedMilliseconds;
            if (remaining < 20) remaining = 20;
            try
            {
                await Task.Delay(remaining, cts.Token);
            }
            catch (OperationCanceledException)
            {
                break;
            }
        }

        WriteStderr("已退出");
        return 0;
    }
}
