using System.Text;

namespace LyricStage.SmtcBridge;

/// <summary>
/// Maps Windows SMTC source app ids (exe names, full paths, AUMIDs) and window process
/// names to friendly app info. Keep in sync with src/sources/apps.js and apps.test coverage.
/// </summary>
internal static class AppMapper
{
    internal sealed record AppInfo(string AppId, string AppName, string? ProviderHint, bool Known);

    private sealed record Rule(string[] Needles, string AppId, string AppName, string? ProviderHint);

    // Order matters: first match wins. All needles are matched case-insensitively.
    private static readonly Rule[] Rules =
    {
        new(new[] { "cloudmusic", "netease", "网易云音乐", "网易云" }, "cloudmusic.exe", "网易云音乐", "netease"),
        new(new[] { "qqmusic", "qq音乐" }, "qqmusic.exe", "QQ音乐", "qq"),
        new(new[] { "kugou", "酷狗" }, "kugou.exe", "酷狗音乐", "kugou"),
        new(new[] { "kwmusic", "kuwo", "酷我" }, "kwmusic.exe", "酷我音乐", "kuwo"),
        new(new[] { "spotify" }, "spotify.exe", "Spotify", "spotify"),
        new(new[] { "foobar" }, "foobar2000.exe", "foobar2000", null),
        new(new[] { "musicbee" }, "musicbee.exe", "MusicBee", null),
        new(new[] { "aimp" }, "aimp.exe", "AIMP", null),
        new(new[] { "applemusic", "apple music", "appleinc.applemusic" }, "applemusic.exe", "Apple Music", null),
        new(new[] { "lxmusic", "lx music", "洛雪音乐", "洛雪" }, "lxmusic.exe", "LX Music", null),
    };

    /// <summary>App ids that are eligible for the window-title fallback (known players only).</summary>
    internal static bool IsMusicApp(string appId)
    {
        foreach (var rule in Rules)
        {
            if (string.Equals(rule.AppId, appId, StringComparison.OrdinalIgnoreCase)) return true;
        }
        return false;
    }

    /// <summary>Resolve an SMTC SourceAppUserModelId (or a window process name) to app info.</summary>
    internal static AppInfo Resolve(string? sourceAppId, string? processName = null)
    {
        var raw = (sourceAppId ?? string.Empty).Trim();
        var proc = (processName ?? string.Empty).Trim();
        var haystack = (raw + " " + proc).ToLowerInvariant();

        if (haystack.Length > 0)
        {
            foreach (var rule in Rules)
            {
                foreach (var needle in rule.Needles)
                {
                    if (haystack.Contains(needle, StringComparison.Ordinal))
                    {
                        return new AppInfo(rule.AppId, rule.AppName, rule.ProviderHint, true);
                    }
                }
            }
        }

        // Unknown app: derive a friendly process/app name from the raw id.
        if (proc.Length > 0)
        {
            return UnknownFromName(proc);
        }
        if (raw.Length > 0)
        {
            return UnknownFromId(raw);
        }
        return new AppInfo("unknown", "未知应用", null, false);
    }

    private static AppInfo UnknownFromName(string processName)
    {
        var name = CleanDisplay(StripExe(processName));
        if (name.Length == 0) name = "未知应用";
        var id = processName.ToLowerInvariant();
        return new AppInfo(id, name, null, false);
    }

    private static AppInfo UnknownFromId(string raw)
    {
        // Full paths: use the basename.
        var baseName = raw;
        var slash = baseName.LastIndexOfAny(new[] { '\\', '/' });
        if (slash >= 0 && slash < baseName.Length - 1) baseName = baseName[(slash + 1)..];

        if (baseName.Contains('!'))
        {
            // AUMID: PackageFamilyName!AppId -> prefer the AppId part.
            var bang = baseName.LastIndexOf('!');
            var appPart = baseName[(bang + 1)..].Trim();
            if (appPart.Length > 0) baseName = appPart;
        }
        else if (!baseName.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) && baseName.Contains('_'))
        {
            // Packaged app id without "!": PFN_<publisherId> -> drop the publisher hash.
            var cut = baseName.IndexOf('_');
            if (cut > 0) baseName = baseName[..cut];
        }

        var display = CleanDisplay(StripExe(baseName));
        if (display.Length == 0) display = "未知应用";
        var id = baseName.Trim().ToLowerInvariant();
        if (id.Length == 0) id = "unknown";
        return new AppInfo(id, display, null, false);
    }

    private static string StripExe(string name)
    {
        name = name.Trim();
        if (name.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) name = name[..^4];
        return name;
    }

    internal static string CleanDisplay(string value)
    {
        var sb = new StringBuilder();
        foreach (var ch in value.Trim())
        {
            if (char.IsControl(ch)) continue;
            sb.Append(ch);
            if (sb.Length >= 80) break;
        }
        return sb.ToString().Trim();
    }
}
