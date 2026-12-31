using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

namespace LyricStage.SmtcBridge;

/// <summary>Result of one read-only NetEase memory timeline probe (one JSON frame).</summary>
internal sealed class NeteaseMemorySample
{
    public bool Available { get; init; }
    public double? RawSeconds { get; init; }
    public long? PositionMs { get; init; }
    public bool? Playing { get; init; }
    public string? Reason { get; init; }
    public double? SecondaryRawSeconds { get; init; }
    public int? ProcessId { get; init; }
    public string? TargetAddress { get; init; }
    public string? ModuleBase { get; init; }
    public string? TargetOffset { get; init; }
    public bool Cached { get; init; }
    public int? HitCount { get; init; }

    internal static NeteaseMemorySample Unavailable(string reason, int? pid = null, bool cached = false, int? hits = null) => new()
    {
        Available = false,
        Reason = reason,
        ProcessId = pid,
        Cached = cached,
        HitCount = hits,
    };
}

/// <summary>
/// Optional, read-only NetEase Cloud Music (cloudmusic.exe 3.x, 64-bit) playback position reader.
///
/// Why: NetEase's SMTC is off by default and the window-title fallback has no progress. The
/// client itself updates a double "position seconds" variable in cloudmusic.dll. We locate the
/// instruction that writes it via a read-only AOB signature (from the community project
/// extrant/163MusicMemLyrics, verified on 3.1.29), then read that double each poll.
///
/// Safety / scope:
///   - OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ) only.
///   - EnumProcessModulesEx / GetModuleInformation to find cloudmusic.dll.
///   - ReadProcessMemory to scan that module ONCE for the signature, then read 8-16 bytes at the
///     resolved target. No writes, no code injection, no other memory, no credentials/tokens.
///   - The fresh target address is cached per process and only re-scanned when the process
///     changes or reading fails (with a cooldown so a mismatching client never rescans every poll).
///   - Any failure degrades to Available=false; SMTC and window-title fallback stay untouched.
///   - Only 64-bit modules are supported (PE machine 0x8664); other architectures degrade.
/// </summary>
internal sealed class NeteaseMemoryReader
{
    private const string ProcessName = "cloudmusic";
    private const string ModuleName = "cloudmusic.dll";
    private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    private const uint PROCESS_VM_READ = 0x0010;
    private const uint LIST_MODULES_ALL = 0x03;

    private const int PatternLength = 32;
    private const int FirstWriteOffset = 16; // F2 0F 11 3D disp32  (target1 = instruction + 8 + disp32)
    private const int SecondWriteOffset = 24; // F2 0F 11 35 disp32 (target2, diagnostics)
    private const int InstructionLength = 8;
    private const long ScanChunkBytes = 4 * 1024 * 1024;
    private const long MaxModuleBytes = 256 * 1024 * 1024;
    private const double MaxValidSeconds = 24 * 3600;
    private const double AdvanceEpsilonSeconds = 0.01;
    private const long PauseThresholdMs = 1200;

    // 66 0F 2E 15 ?? ?? ?? ?? 7A 06 0F 84 C9 00 00 00 F2 0F 11 3D ?? ?? ?? ?? F2 0F 11 35 ?? ?? ?? ??
    private static readonly byte[] Pattern =
    {
        0x66, 0x0F, 0x2E, 0x15, 0x00, 0x00, 0x00, 0x00,
        0x7A, 0x06,
        0x0F, 0x84, 0xC9, 0x00, 0x00, 0x00,
        0xF2, 0x0F, 0x11, 0x3D, 0x00, 0x00, 0x00, 0x00,
        0xF2, 0x0F, 0x11, 0x35, 0x00, 0x00, 0x00, 0x00,
    };

    private static readonly bool[] PatternMask = BuildMask();

    private readonly Action<string> _log;

    // Resolved target cache (per process instance + module load).
    private bool _resolved;
    private int _pid;
    private long _processStartTicks;
    private long _moduleBase;
    private long _targetAddress;
    private long _secondaryTargetAddress;

    // Scan throttling / diagnostics.
    private long _nextScanAt;
    private string _lastReason = "not_scanned";
    private int? _lastPid;

    // Playing hint state (the Node side owns the authoritative playing/paused state machine).
    private double? _lastValidSeconds;
    private long _lastAdvanceAtMs;
    private bool? _playingHint;

    internal NeteaseMemoryReader(Action<string> log)
    {
        _log = log;
    }

    internal NeteaseMemorySample Collect()
    {
        var now = Environment.TickCount64;
        List<Process> processes;
        try
        {
            processes = new List<Process>(Process.GetProcessesByName(ProcessName));
            processes.Sort((a, b) => a.Id.CompareTo(b.Id));
        }
        catch
        {
            return NeteaseMemorySample.Unavailable("process_enum_failed", null);
        }

        try
        {
            if (processes.Count == 0)
            {
                ResetCache("cloudmusic_not_running");
                _nextScanAt = 0;
                _lastPid = null;
                return NeteaseMemorySample.Unavailable("cloudmusic_not_running");
            }

            // 1) Fast path: cached target for the same process instance.
            if (_resolved)
            {
                var proc = processes.Find((p) => p.Id == _pid);
                if (proc != null && ProcessStillMatches(proc))
                {
                    IntPtr h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, false, _pid);
                    if (h != IntPtr.Zero)
                    {
                        try
                        {
                            var sample = ReadFromTarget(h, _pid, _moduleBase, _targetAddress, _secondaryTargetAddress, now, cached: true, hits: 1);
                            if (sample != null) return sample;
                        }
                        finally
                        {
                            CloseHandle(h);
                        }
                    }
                    // Read failed (process exiting / module unloaded): invalidate and rescan below.
                    _log("网易云内存时间轴：缓存地址读取失败，将重新扫描");
                    ResetCache("read_failed");
                    _nextScanAt = 0;
                }
                else
                {
                    ResetCache("process_changed");
                    _nextScanAt = 0;
                }
            }

            // 2) Throttled rescan path.
            if (now < _nextScanAt)
            {
                return NeteaseMemorySample.Unavailable(_lastReason, _lastPid, cached: false);
            }

            _lastPid = null;
            string lastReason = "module_not_found";
            int? lastPid = null;
            foreach (var proc in processes)
            {
                var result = TryResolveProcess(proc, now, out var reason, out var hintPid);
                if (hintPid.HasValue) lastPid = hintPid;
                _lastPid = lastPid;
                if (result != null)
                {
                    _lastReason = "ok";
                    _nextScanAt = 0;
                    return result;
                }
                lastReason = reason ?? lastReason;
            }

            _lastReason = lastReason;
            _nextScanAt = now + ScanRetryDelayMs(lastReason);
            return NeteaseMemorySample.Unavailable(lastReason, _lastPid, cached: false);
        }
        catch (Exception ex)
        {
            _log("网易云内存读取异常（已降级）：" + ex.GetType().Name + ": " + ex.Message);
            return NeteaseMemorySample.Unavailable("memory_reader_error", _lastPid);
        }
        finally
        {
            foreach (var p in processes)
            {
                try { p.Dispose(); } catch { }
            }
        }
    }

    private static long ScanRetryDelayMs(string reason)
    {
        return reason switch
        {
            "pattern_not_found" or "pattern_not_unique" or "unsupported_arch" or "module_read_failed" or "target_read_failed" => 5000,
            _ => 1500,
        };
    }

    private void ResetCache(string reason)
    {
        _resolved = false;
        _pid = 0;
        _processStartTicks = 0;
        _moduleBase = 0;
        _targetAddress = 0;
        _secondaryTargetAddress = 0;
        _lastValidSeconds = null;
        _lastAdvanceAtMs = 0;
        _playingHint = null;
        _lastReason = reason;
    }

    private bool ProcessStillMatches(Process proc)
    {
        if (_processStartTicks == 0) return true;
        var ticks = TryStartTicks(proc);
        return ticks == 0 || ticks == _processStartTicks;
    }

    private static long TryStartTicks(Process proc)
    {
        try
        {
            return proc.StartTime.ToUniversalTime().Ticks;
        }
        catch
        {
            return 0;
        }
    }

    /// <summary>Open the process, find cloudmusic.dll, scan it once, cache and read the target.</summary>
    private NeteaseMemorySample? TryResolveProcess(Process proc, long now, out string reason, out int? pidHint)
    {
        reason = "module_not_found";
        pidHint = null;
        var pid = proc.Id;

        IntPtr h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, false, pid);
        if (h == IntPtr.Zero)
        {
            reason = "open_process_failed";
            return null;
        }

        try
        {
            pidHint = pid;
            var modules = EnumModules(h);
            if (modules == null)
            {
                reason = "enum_modules_failed";
                return null;
            }

            IntPtr cloudModule = IntPtr.Zero;
            foreach (var mod in modules)
            {
                var sb = new StringBuilder(1024);
                var len = GetModuleFileNameExW(h, mod, sb, (uint)sb.Capacity);
                if (len == 0) continue;
                var path = sb.ToString();
                var fileName = path.Substring(path.LastIndexOfAny(new[] { '\\', '/' }) + 1);
                if (string.Equals(fileName, ModuleName, StringComparison.OrdinalIgnoreCase))
                {
                    cloudModule = mod;
                    break;
                }
            }

            if (cloudModule == IntPtr.Zero)
            {
                reason = "module_not_found";
                return null;
            }

            if (!GetModuleInformation(h, cloudModule, out var info, (uint)Marshal.SizeOf<MODULEINFO>()))
            {
                reason = "module_info_failed";
                return null;
            }

            var moduleBase = info.lpBaseOfDll.ToInt64();
            var moduleSize = (long)info.SizeOfImage;
            if (moduleBase <= 0 || moduleSize <= 0 || moduleSize > MaxModuleBytes)
            {
                reason = "module_info_failed";
                return null;
            }

            if (!Is64BitPe(h, moduleBase))
            {
                reason = "unsupported_arch";
                return null;
            }

            var sw = Stopwatch.StartNew();
            var scan = ScanModule(h, moduleBase, moduleSize);
            sw.Stop();
            if (scan == null)
            {
                reason = "module_read_failed";
                return null;
            }
            if (scan.Value.Hits == 0)
            {
                reason = "pattern_not_found";
                _log($"网易云内存时间轴：cloudmusic.dll 未命中签名（扫描 {moduleSize / 1048576.0:F1}MB，{sw.ElapsedMilliseconds}ms；客户端版本可能不受支持）");
                return null;
            }
            if (scan.Value.Hits > 1)
            {
                reason = "pattern_not_unique";
                _log($"网易云内存时间轴：签名命中 {scan.Value.Hits} 处（不唯一），放弃使用（扫描 {sw.ElapsedMilliseconds}ms）");
                return null;
            }

            var target = scan.Value.Target!.Value;
            var secondary = scan.Value.Secondary ?? 0;

            // Validate that the target is readable before caching it.
            var probe = ReadBytes(h, target, 8);
            if (probe == null)
            {
                reason = "target_read_failed";
                return null;
            }

            _resolved = true;
            _pid = pid;
            _processStartTicks = TryStartTicks(proc);
            _moduleBase = moduleBase;
            _targetAddress = target;
            _secondaryTargetAddress = secondary;
            _lastValidSeconds = null;
            _lastAdvanceAtMs = now;
            _playingHint = null;

            var sample = ReadFromTarget(h, pid, moduleBase, target, secondary, now, cached: false, hits: 1);
            if (sample != null)
            {
                _log($"网易云内存时间轴：签名唯一命中 pid={pid} module=cloudmusic.dll base=0x{moduleBase:X} target=0x{target:X} offset=0x{target - moduleBase:X}（扫描 {moduleSize / 1048576.0:F1}MB，{sw.ElapsedMilliseconds}ms）");
                return sample;
            }

            ResetCache("target_read_failed");
            reason = "target_read_failed";
            return null;
        }
        catch (Exception ex)
        {
            reason = "resolver_error";
            _log("网易云内存时间轴：定位异常（已降级）：" + ex.GetType().Name + ": " + ex.Message);
            return null;
        }
        finally
        {
            CloseHandle(h);
        }
    }

    /// <summary>Read the cached target (and secondary diagnostic double) and build the sample.</summary>
    private NeteaseMemorySample? ReadFromTarget(IntPtr h, int pid, long moduleBase, long target, long secondary, long now, bool cached, int? hits)
    {
        var bytes = ReadBytes(h, target, 8);
        if (bytes == null) return null;
        var raw = BitConverter.ToDouble(bytes, 0);

        double? secondaryValue = null;
        if (secondary > 0)
        {
            var second = ReadBytes(h, secondary, 8);
            if (second != null)
            {
                var v = BitConverter.ToDouble(second, 0);
                if (double.IsFinite(v)) secondaryValue = Math.Round(v, 3);
            }
        }

        var targetHex = "0x" + target.ToString("X");
        var baseHex = "0x" + moduleBase.ToString("X");
        var offsetHex = "0x" + (target - moduleBase).ToString("X");

        if (!double.IsFinite(raw) || raw < 0 || raw >= MaxValidSeconds)
        {
            // Not a trustworthy position (-1 is common when the client is paused/stopped or has
            // no active track). Never invent progress; the Node side falls back to window mode.
            _lastValidSeconds = null;
            _playingHint = null;
            _lastAdvanceAtMs = now;
            var reason = !double.IsFinite(raw) ? "raw_not_finite" : (raw < 0 ? "raw_negative" : "raw_out_of_range");
            return new NeteaseMemorySample
            {
                Available = false,
                RawSeconds = double.IsFinite(raw) ? Math.Round(raw, 3) : null,
                PositionMs = null,
                Playing = null,
                Reason = reason,
                SecondaryRawSeconds = secondaryValue,
                ProcessId = pid,
                TargetAddress = targetHex,
                ModuleBase = baseHex,
                TargetOffset = offsetHex,
                Cached = cached,
                HitCount = hits,
            };
        }

        var rounded = Math.Round(raw, 3);
        var playing = UpdatePlayingHint(rounded, now);
        var positionMs = (long)Math.Round(rounded * 1000.0);
        if (positionMs < 0) positionMs = 0;

        return new NeteaseMemorySample
        {
            Available = true,
            RawSeconds = rounded,
            PositionMs = positionMs,
            Playing = playing,
            Reason = null,
            SecondaryRawSeconds = secondaryValue,
            ProcessId = pid,
            TargetAddress = targetHex,
            ModuleBase = baseHex,
            TargetOffset = offsetHex,
            Cached = cached,
            HitCount = hits,
        };
    }

    private bool? UpdatePlayingHint(double rawSeconds, long now)
    {
        if (_lastValidSeconds == null)
        {
            _lastValidSeconds = rawSeconds;
            _lastAdvanceAtMs = now;
            _playingHint = true; // first sample: assume playing until proven stalled
            return _playingHint;
        }

        var delta = rawSeconds - _lastValidSeconds.Value;
        _lastValidSeconds = rawSeconds;
        if (Math.Abs(delta) > AdvanceEpsilonSeconds)
        {
            // Forward progress or a seek (both directions): active.
            _lastAdvanceAtMs = now;
            _playingHint = true;
        }
        else if (_playingHint == true && now - _lastAdvanceAtMs >= PauseThresholdMs)
        {
            _playingHint = false;
        }
        return _playingHint;
    }

    // ── read-only Win32 helpers ────────────────────────────────────────────────

    private static byte[]? ReadBytes(IntPtr h, long address, int length)
    {
        if (h == IntPtr.Zero || address <= 0 || length <= 0) return null;
        var buffer = new byte[length];
        if (!ReadProcessMemory(h, (IntPtr)address, buffer, (IntPtr)length, out var read)) return null;
        if (read.ToInt64() != length) return null;
        return buffer;
    }

    private static bool Is64BitPe(IntPtr h, long moduleBase)
    {
        var dos = ReadBytes(h, moduleBase, 0x40);
        if (dos == null || dos[0] != (byte)'M' || dos[1] != (byte)'Z') return false;
        var peOffset = BitConverter.ToInt32(dos, 0x3C);
        if (peOffset <= 0) return false;
        var pe = ReadBytes(h, moduleBase + peOffset, 6);
        if (pe == null || pe[0] != (byte)'P' || pe[1] != (byte)'E' || pe[2] != 0 || pe[3] != 0) return false;
        var machine = BitConverter.ToUInt16(pe, 4);
        return machine == 0x8664; // AMD64
    }

    private static IntPtr[]? EnumModules(IntPtr h)
    {
        var capacity = 1024;
        var modules = new IntPtr[capacity];
        var bytes = (uint)(capacity * IntPtr.Size);
        if (!EnumProcessModulesEx(h, modules, bytes, out var needed, LIST_MODULES_ALL)) return null;
        if (needed > bytes)
        {
            capacity = (int)(needed / (uint)IntPtr.Size) + 8;
            modules = new IntPtr[capacity];
            bytes = (uint)(capacity * IntPtr.Size);
            if (!EnumProcessModulesEx(h, modules, bytes, out needed, LIST_MODULES_ALL)) return null;
        }
        var count = (int)(needed / (uint)IntPtr.Size);
        if (count <= 0) return Array.Empty<IntPtr>();
        var result = new IntPtr[count];
        Array.Copy(modules, result, count);
        return result;
    }

    private readonly record struct ScanResult(int Hits, long? Target, long? Secondary);

    /// <summary>Scan the module bytes in chunks exactly once; count signature hits.</summary>
    private static ScanResult? ScanModule(IntPtr h, long moduleBase, long moduleSize)
    {
        var hits = new List<long>(2);
        var chunk = (int)ScanChunkBytes;
        for (long offset = 0; offset < moduleSize; offset += chunk)
        {
            var readLength = (int)Math.Min(chunk + PatternLength - 1, moduleSize - offset);
            var data = ReadBytes(h, moduleBase + offset, readLength);
            if (data == null) return null;

            var limit = readLength - PatternLength;
            for (var i = 0; i <= limit; i++)
            {
                if (!MatchesAt(data, i)) continue;
                hits.Add(moduleBase + offset + i);
                if (hits.Count >= 2) return new ScanResult(hits.Count, null, null);
            }
        }

        if (hits.Count == 0) return new ScanResult(0, null, null);
        if (hits.Count > 1) return new ScanResult(hits.Count, null, null);

        var matchAddress = hits[0];
        var patternBytes = ReadBytes(h, matchAddress, PatternLength);
        if (patternBytes == null) return null;
        var disp1 = BitConverter.ToInt32(patternBytes, FirstWriteOffset + 4);
        var target = matchAddress + FirstWriteOffset + InstructionLength + disp1;
        long? secondary = null;
        var disp2 = BitConverter.ToInt32(patternBytes, SecondWriteOffset + 4);
        var secondTarget = matchAddress + SecondWriteOffset + InstructionLength + disp2;
        if (secondTarget > 0) secondary = secondTarget;
        return new ScanResult(1, target, secondary);
    }

    private static bool MatchesAt(byte[] data, int offset)
    {
        for (var i = 0; i < PatternLength; i++)
        {
            if (PatternMask[i] && data[offset + i] != Pattern[i]) return false;
        }
        return true;
    }

    private static bool[] BuildMask()
    {
        var mask = new bool[PatternLength];
        Array.Fill(mask, true);
        for (var i = 0; i < 4; i++)
        {
            mask[4 + i] = false;   // disp32 of UCOMISD
            mask[20 + i] = false;  // disp32 of first MOVSD (target1)
            mask[28 + i] = false;  // disp32 of second MOVSD (target2)
        }
        return mask;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MODULEINFO
    {
        public IntPtr lpBaseOfDll;
        public uint SizeOfImage;
        public IntPtr EntryPoint;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, int dwProcessId);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr hObject);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool ReadProcessMemory(IntPtr hProcess, IntPtr lpBaseAddress, [Out] byte[] lpBuffer, IntPtr nSize, out IntPtr lpNumberOfBytesRead);

    [DllImport("psapi.dll", SetLastError = true)]
    private static extern bool EnumProcessModulesEx(IntPtr hProcess, [Out] IntPtr[] lphModule, uint cb, out uint lpcbNeeded, uint dwFilterFlag);

    [DllImport("psapi.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern uint GetModuleFileNameExW(IntPtr hProcess, IntPtr hModule, StringBuilder lpFilename, uint nSize);

    [DllImport("psapi.dll", SetLastError = true)]
    private static extern bool GetModuleInformation(IntPtr hProcess, IntPtr hModule, out MODULEINFO lpmodinfo, uint cb);
}
