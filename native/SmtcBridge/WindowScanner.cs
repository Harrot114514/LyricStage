using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;

namespace LyricStage.SmtcBridge;

internal sealed record WindowSample(
    string AppId,
    string AppName,
    string? ProviderHint,
    string WindowTitle,
    string Title,
    string Artist);

internal sealed record ParsedWindowTitle(string Title, string Artist, bool Parsed, bool IsShell);

/// <summary>
/// Parses known player window titles into title/artist. Real NetEase format:
///   "白線を渡って - seatrus"  (song - artist), sometimes with " - 网易云音乐" suffix.
/// Rules: strip known app suffix(es), split on spaced dash, first segment = title,
/// remaining segments joined = artist. Single-segment titles are kept as title with
/// artist "". App-only shell titles are ignored by the scanner.
/// Keep in sync with src/sources/apps.js parseWindowTitle().
/// </summary>
internal static class WindowTitleParser
{
    private static readonly Regex SuffixRegex = new(
        @"\s*[-–—|·]\s*(?:网易云音乐|网易云|QQ音乐|酷狗音乐|酷狗|酷我音乐|酷我|Spotify(?: Free| Premium)?|foobar2000|MusicBee|AIMP|Apple Music|LX Music|洛雪音乐)\s*$",
        RegexOptions.IgnoreCase | RegexOptions.Compiled);

    private static readonly Regex SplitRegex = new(
        @"\s+[-–—－]\s+",
        RegexOptions.Compiled);

    private static readonly HashSet<string> ShellLabels = new(StringComparer.OrdinalIgnoreCase)
    {
        "网易云音乐", "网易云", "QQ音乐", "酷狗音乐", "酷狗", "酷我音乐", "酷我",
        "Spotify", "Spotify Free", "Spotify Premium", "foobar2000", "MusicBee",
        "AIMP", "Apple Music", "LX Music", "洛雪音乐", "洛雪",
    };

    internal static string Clean(string? value, int maxLength = 300)
    {
        if (string.IsNullOrEmpty(value)) return string.Empty;
        var sb = new StringBuilder(Math.Min(value.Length, maxLength));
        var pendingSpace = false;
        foreach (var raw in value)
        {
            var ch = char.IsControl(raw) ? ' ' : raw;
            if (char.IsWhiteSpace(ch))
            {
                if (sb.Length > 0) pendingSpace = true;
                continue;
            }
            if (pendingSpace)
            {
                sb.Append(' ');
                pendingSpace = false;
            }
            sb.Append(ch);
            if (sb.Length >= maxLength) break;
        }
        return sb.ToString().Trim();
    }

    internal static ParsedWindowTitle Parse(string? rawTitle, string appName = "")
    {
        var raw = Clean(rawTitle);
        if (raw.Length == 0) return new ParsedWindowTitle("", "", false, true);

        var cleaned = raw;
        for (var i = 0; i < 3; i++)
        {
            var next = SuffixRegex.Replace(cleaned, string.Empty).Trim();
            if (next.Length == 0 || next == cleaned) break;
            cleaned = next;
        }

        if (IsShell(cleaned, appName))
        {
            return new ParsedWindowTitle(raw, "", false, true);
        }

        var parts = SplitRegex.Split(cleaned)
            .Select(p => p.Trim())
            .Where(p => p.Length > 0)
            .ToArray();

        if (parts.Length == 0)
        {
            return new ParsedWindowTitle(raw, "", false, false);
        }
        if (parts.Length == 1)
        {
            return new ParsedWindowTitle(WindowTitleParser.Clean(parts[0], 300), "", false, false);
        }

        var title = Clean(parts[0], 300);
        var artist = Clean(string.Join(" - ", parts.Skip(1)), 300);
        if (title.Length == 0)
        {
            return new ParsedWindowTitle(raw, "", false, false);
        }
        return new ParsedWindowTitle(title, artist, artist.Length > 0, false);
    }

    private static bool IsShell(string text, string appName)
    {
        if (ShellLabels.Contains(text)) return true;
        if (!string.IsNullOrWhiteSpace(appName) && string.Equals(text, appName.Trim(), StringComparison.OrdinalIgnoreCase)) return true;
        return false;
    }
}

/// <summary>
/// Enumerates visible top-level windows owned by known music player processes and turns
/// their titles into fallback "now playing" candidates. Only public window titles are read.
/// </summary>
internal static class WindowScanner
{
    private const int GWL_EXSTYLE = -20;
    private const long WS_EX_TOOLWINDOW = 0x00000080L;
    private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    private const int MaxWindows = 12;

    private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowTextW(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowTextLengthW(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")]
    private static extern IntPtr GetWindowLongPtrW(IntPtr hWnd, int nIndex);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool QueryFullProcessImageNameW(IntPtr hProcess, uint dwFlags, StringBuilder lpExeName, ref int lpdwSize);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr hObject);

    private sealed record RawWindow(string ProcessName, AppMapper.AppInfo App, string WindowTitle);

    internal static List<WindowSample> Scan()
    {
        var raw = new List<RawWindow>();

        try
        {
            EnumWindows((hWnd, _) =>
            {
                try
                {
                    if (!IsWindowVisible(hWnd)) return true;
                    if ((GetWindowLongPtrW(hWnd, GWL_EXSTYLE).ToInt64() & WS_EX_TOOLWINDOW) != 0) return true;

                    var length = GetWindowTextLengthW(hWnd);
                    if (length <= 0) return true;
                    var buffer = new StringBuilder(Math.Min(length + 2, 4096));
                    var copied = GetWindowTextW(hWnd, buffer, buffer.Capacity);
                    if (copied <= 0) return true;
                    var title = WindowTitleParser.Clean(buffer.ToString());
                    if (title.Length == 0) return true;

                    GetWindowThreadProcessId(hWnd, out var pid);
                    if (pid == 0) return true;
                    var processName = GetProcessName(pid);
                    if (string.IsNullOrEmpty(processName)) return true;

                    var app = AppMapper.Resolve(processName, processName);
                    if (!app.Known || !AppMapper.IsMusicApp(app.AppId)) return true;

                    raw.Add(new RawWindow(processName, app, title));
                }
                catch
                {
                    // Never let a single window abort enumeration.
                }
                return true;
            }, IntPtr.Zero);
        }
        catch
        {
            // EnumWindows unavailable: fallback simply yields nothing.
        }

        var result = new List<WindowSample>();
        foreach (var group in raw.GroupBy(w => w.App.AppId, StringComparer.OrdinalIgnoreCase))
        {
            var candidates = group
                .Select(w =>
                {
                    var parsed = WindowTitleParser.Parse(w.WindowTitle, w.App.AppName);
                    return (w, parsed);
                })
                .Where(x => !x.parsed.IsShell)
                .ToList();

            var parsedOnes = candidates.Where(x => x.parsed.Parsed).ToList();
            var chosen = parsedOnes.Count > 0 ? parsedOnes : candidates;

            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var (w, parsed) in chosen)
            {
                var key = w.App.AppId + "\u0001" + parsed.Title + "\u0001" + parsed.Artist;
                if (!seen.Add(key)) continue;
                result.Add(new WindowSample(
                    w.App.AppId,
                    w.App.AppName,
                    w.App.ProviderHint,
                    w.WindowTitle,
                    parsed.Title,
                    parsed.Artist));
            }
        }

        return result
            .OrderBy(w => w.Artist.Length > 0 ? 0 : 1)
            .ThenBy(w => w.AppId, StringComparer.OrdinalIgnoreCase)
            .ThenBy(w => w.Title, StringComparer.OrdinalIgnoreCase)
            .ThenBy(w => w.WindowTitle, StringComparer.OrdinalIgnoreCase)
            .Take(MaxWindows)
            .ToList();
    }

    private static string GetProcessName(uint pid)
    {
        var handle = IntPtr.Zero;
        try
        {
            handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
            if (handle != IntPtr.Zero)
            {
                var size = 1024;
                var sb = new StringBuilder(size);
                if (QueryFullProcessImageNameW(handle, 0, sb, ref size))
                {
                    var full = sb.ToString();
                    var slash = full.LastIndexOfAny(new[] { '\\', '/' });
                    return slash >= 0 ? full[(slash + 1)..] : full;
                }
            }
        }
        catch
        {
            // fall through to Process fallback
        }
        finally
        {
            if (handle != IntPtr.Zero) CloseHandle(handle);
        }

        try
        {
            using var process = Process.GetProcessById((int)pid);
            return process.ProcessName + ".exe";
        }
        catch
        {
            return string.Empty;
        }
    }
}
