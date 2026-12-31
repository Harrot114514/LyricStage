using System.Text;
using Windows.Media.Control;
using Windows.Storage.Streams;

namespace LyricStage.SmtcBridge;

internal sealed class SessionSample
{
    public string AppId { get; init; } = "";
    public string AppName { get; init; } = "";
    public string? ProviderHint { get; init; }
    public string Title { get; init; } = "";
    public string Artist { get; init; } = "";
    public string Album { get; init; } = "";
    public string? AlbumArt { get; init; }
    public bool IncludeAlbumArt { get; init; }
    public string Status { get; init; } = "stopped";
    public long PositionMs { get; init; }
    public long DurationMs { get; init; }
    public string SourceAppId { get; init; } = "";
    public long UpdatedAt { get; init; }
}

internal sealed class SnapshotResult
{
    public long UpdatedAt { get; init; }
    public List<SessionSample> Sessions { get; init; } = new();
    public List<WindowSample> Windows { get; init; } = new();
    public NeteaseMemorySample NeteaseMemory { get; init; } = NeteaseMemorySample.Unavailable("not_collected");
}

/// <summary>
/// Polls Windows SMTC sessions. Emits raw timeline values; the Node side owns the
/// progress stabilizer (stall / backward detection + local-clock estimation).
/// </summary>
internal sealed class SmtcCollector
{
    internal const int ArtMaxBytes = 1_500_000;
    private const int MetadataTimeoutMs = 1300;
    private const int ArtTimeoutMs = 1800;
    private const int ArtRetryMs = 4000;
    private const long MaxTimelineMs = 604_800_000; // 7 days, guards nonsense values

    private readonly GlobalSystemMediaTransportControlsSessionManager _manager;
    private readonly bool _artEnabled;
    private readonly bool _memoryEnabled;
    private readonly NeteaseMemoryReader _memoryReader;
    private readonly Action<string> _log;
    private readonly Dictionary<string, SessionCache> _sessions = new(StringComparer.Ordinal);
    private readonly Dictionary<string, long> _lastLoggedAt = new(StringComparer.Ordinal);

    private sealed class SessionCache
    {
        public string Title = "";
        public string Artist = "";
        public string Album = "";
        public bool HasMetadata;
        public ArtState Art = new();
    }

    private sealed class ArtState
    {
        public string TrackId = "";
        public string? Url;
        public bool Loaded;
        public long LastAttemptAt;
        public string? LastEmittedTrackId;
        public string? LastEmittedUrl;
        public bool Loading;
    }

    internal SmtcCollector(GlobalSystemMediaTransportControlsSessionManager manager, bool artEnabled, bool memoryEnabled, Action<string> log)
    {
        _manager = manager;
        _artEnabled = artEnabled;
        _memoryEnabled = memoryEnabled;
        _memoryReader = new NeteaseMemoryReader(log);
        _log = log;
    }

    internal async Task<SnapshotResult> CollectAsync(bool once, bool includeWindows)
    {
        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var samples = new List<SessionSample>();
        var seenKeys = new HashSet<string>(StringComparer.Ordinal);

        IReadOnlyList<GlobalSystemMediaTransportControlsSession> sessions;
        try
        {
            sessions = _manager.GetSessions();
        }
        catch (Exception ex)
        {
            LogThrottled("list", "读取 SMTC 会话列表失败：" + ex.Message);
            sessions = Array.Empty<GlobalSystemMediaTransportControlsSession>();
        }

        foreach (var session in sessions)
        {
            string sourceAppId = "";
            try
            {
                sourceAppId = (session.SourceAppUserModelId ?? "").Trim();
            }
            catch (Exception ex)
            {
                LogThrottled("src", "读取 SourceAppUserModelId 失败：" + ex.Message);
            }
            if (sourceAppId.Length == 0) sourceAppId = "unknown-session";
            if (!seenKeys.Add(sourceAppId)) continue; // one session per source app

            try
            {
                var sample = await CollectOneAsync(session, sourceAppId, now, once);
                if (sample != null) samples.Add(sample);
            }
            catch (Exception ex)
            {
                LogThrottled("session:" + sourceAppId, $"处理会话 {sourceAppId} 失败：{ex.GetType().Name}: {ex.Message}");
            }
        }

        // Drop cached metadata for sessions that disappeared.
        foreach (var key in _sessions.Keys.Where(k => !seenKeys.Contains(k)).ToList())
        {
            _sessions.Remove(key);
        }

        var windows = includeWindows ? WindowScanner.Scan() : new List<WindowSample>();

        // Optional read-only NetEase memory timeline probe. Never affects SMTC/window output;
        // failures simply produce an unavailable sample.
        NeteaseMemorySample memory;
        if (_memoryEnabled)
        {
            try
            {
                memory = _memoryReader.Collect();
            }
            catch (Exception ex)
            {
                LogThrottled("memory", "网易云内存时间轴读取异常（已降级）：" + ex.GetType().Name + ": " + ex.Message);
                memory = NeteaseMemorySample.Unavailable("memory_reader_error");
            }
        }
        else
        {
            memory = NeteaseMemorySample.Unavailable("memory_disabled");
        }

        return new SnapshotResult { UpdatedAt = now, Sessions = samples, Windows = windows, NeteaseMemory = memory };
    }

    private async Task<SessionSample?> CollectOneAsync(
        GlobalSystemMediaTransportControlsSession session,
        string sourceAppId,
        long now,
        bool once)
    {
        var status = "stopped";
        try
        {
            var playback = session.GetPlaybackInfo();
            status = MapStatus(playback?.PlaybackStatus);
        }
        catch (Exception ex)
        {
            LogThrottled("playback:" + sourceAppId, $"读取播放状态失败（{sourceAppId}）：{ex.Message}");
        }

        long positionMs = 0;
        long durationMs = 0;
        try
        {
            var timeline = session.GetTimelineProperties();
            if (timeline != null)
            {
                var start = timeline.StartTime;
                var end = timeline.EndTime;
                var position = timeline.Position;
                durationMs = ToMs(end - start);
                positionMs = ToMs(position - start);
                if (durationMs < 0 || durationMs > MaxTimelineMs) durationMs = 0;
                if (positionMs < 0 || positionMs > MaxTimelineMs) positionMs = 0;
            }
        }
        catch (Exception ex)
        {
            LogThrottled("timeline:" + sourceAppId, $"读取进度失败（{sourceAppId}）：{ex.Message}");
        }

        GlobalSystemMediaTransportControlsSessionMediaProperties? props = null;
        try
        {
            var operation = session.TryGetMediaPropertiesAsync();
            if (operation != null)
            {
                props = await operation.AsTask().WaitAsync(TimeSpan.FromMilliseconds(MetadataTimeoutMs));
            }
        }
        catch (TimeoutException)
        {
            LogThrottled("meta-timeout:" + sourceAppId, $"读取媒体信息超时（{sourceAppId}），尝试沿用上次结果");
        }
        catch (Exception ex)
        {
            LogThrottled("meta:" + sourceAppId, $"读取媒体信息失败（{sourceAppId}）：{ex.GetType().Name}: {ex.Message}");
        }

        var cache = _sessions.TryGetValue(sourceAppId, out var existing) ? existing : new SessionCache();
        string title;
        string artist;
        string album;
        var fromCache = false;

        if (props != null)
        {
            title = CleanText(props.Title, 300);
            artist = CleanText(props.Artist, 300);
            if (artist.Length == 0) artist = CleanText(props.AlbumArtist, 300);
            album = CleanText(props.AlbumTitle, 300);
            cache.Title = title;
            cache.Artist = artist;
            cache.Album = album;
            cache.HasMetadata = true;
        }
        else if (cache.HasMetadata)
        {
            title = cache.Title;
            artist = cache.Artist;
            album = cache.Album;
            fromCache = true;
        }
        else
        {
            // No metadata at all and no previous snapshot: nothing useful to report.
            return null;
        }

        // Skip empty shells unless the player claims to be actively playing/paused.
        if (title.Length == 0 && artist.Length == 0 && album.Length == 0 && status == "stopped")
        {
            return null;
        }

        _sessions[sourceAppId] = cache;

        var app = AppMapper.Resolve(sourceAppId);
        var trackId = title + "\u0001" + artist + "\u0001" + album;
        var art = cache.Art;
        if (!string.Equals(art.TrackId, trackId, StringComparison.Ordinal))
        {
            art.TrackId = trackId;
            art.Url = null;
            art.Loaded = false;
            art.LastAttemptAt = 0;
            art.LastEmittedTrackId = null;
            art.LastEmittedUrl = null;
        }

        if (_artEnabled && !fromCache && props != null && !art.Loading)
        {
            var due = once || !art.Loaded || (art.Url == null && now - art.LastAttemptAt >= ArtRetryMs);
            if (due)
            {
                art.Loading = true;
                try
                {
                    art.Url = await ReadArtAsync(props);
                }
                catch (Exception ex)
                {
                    art.Url = null;
                    LogThrottled("art:" + sourceAppId, $"读取封面失败（{sourceAppId}）：{ex.GetType().Name}: {ex.Message}");
                }
                finally
                {
                    art.Loading = false;
                    art.Loaded = true;
                    art.LastAttemptAt = now;
                }
            }
        }

        var includeArt = once ||
                         (art.Url != null &&
                          (!string.Equals(art.LastEmittedTrackId, trackId, StringComparison.Ordinal) ||
                           !string.Equals(art.LastEmittedUrl, art.Url, StringComparison.Ordinal)));
        if (includeArt)
        {
            art.LastEmittedTrackId = trackId;
            art.LastEmittedUrl = art.Url;
        }

        return new SessionSample
        {
            AppId = app.AppId,
            AppName = app.AppName,
            ProviderHint = app.ProviderHint,
            Title = title,
            Artist = artist,
            Album = album,
            AlbumArt = art.Url,
            IncludeAlbumArt = includeArt,
            Status = status,
            PositionMs = positionMs,
            DurationMs = durationMs,
            SourceAppId = sourceAppId,
            UpdatedAt = now,
        };
    }

    private static string MapStatus(GlobalSystemMediaTransportControlsSessionPlaybackStatus? status)
    {
        return status switch
        {
            GlobalSystemMediaTransportControlsSessionPlaybackStatus.Playing => "playing",
            GlobalSystemMediaTransportControlsSessionPlaybackStatus.Paused => "paused",
            _ => "stopped",
        };
    }

    private static long ToMs(TimeSpan span)
    {
        var ms = span.TotalMilliseconds;
        if (double.IsNaN(ms) || double.IsInfinity(ms)) return 0;
        return (long)Math.Round(ms);
    }

    private static string CleanText(string? value, int maxLength)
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

    private static async Task<string?> ReadArtAsync(GlobalSystemMediaTransportControlsSessionMediaProperties props)
    {
        var thumbnail = props.Thumbnail;
        if (thumbnail == null) return null;

        using var stream = await thumbnail.OpenReadAsync().AsTask().WaitAsync(TimeSpan.FromMilliseconds(ArtTimeoutMs));
        if (stream == null) return null;
        var size = stream.Size;
        if (size == 0 || size > ArtMaxBytes) return null;

        var contentType = stream.ContentType ?? string.Empty;
        byte[] bytes;
        using (var reader = new DataReader(stream.GetInputStreamAt(0)))
        {
            var loaded = await reader.LoadAsync((uint)size).AsTask().WaitAsync(TimeSpan.FromMilliseconds(ArtTimeoutMs));
            if (loaded < (uint)size) return null;
            bytes = new byte[(int)size];
            reader.ReadBytes(bytes);
        }

        var mime = SniffMime(bytes, contentType);
        if (mime == null) return null;
        return "data:" + mime + ";base64," + Convert.ToBase64String(bytes);
    }

    private static string? SniffMime(byte[] b, string? contentType)
    {
        if (b.Length >= 3 && b[0] == 0xFF && b[1] == 0xD8 && b[2] == 0xFF) return "image/jpeg";
        if (b.Length >= 8 && b[0] == 0x89 && b[1] == 0x50 && b[2] == 0x4E && b[3] == 0x47 &&
            b[4] == 0x0D && b[5] == 0x0A && b[6] == 0x1A && b[7] == 0x0A) return "image/png";
        if (b.Length >= 6 && b[0] == 0x47 && b[1] == 0x49 && b[2] == 0x46 && b[3] == 0x38) return "image/gif";
        if (b.Length >= 12 && b[0] == 0x52 && b[1] == 0x49 && b[2] == 0x46 && b[3] == 0x46 &&
            b[8] == 0x57 && b[9] == 0x45 && b[10] == 0x42 && b[11] == 0x50) return "image/webp";
        if (b.Length >= 2 && b[0] == 0x42 && b[1] == 0x4D) return "image/bmp";

        var ct = (contentType ?? string.Empty).Split(';')[0].Trim().ToLowerInvariant();
        return ct switch
        {
            "image/jpeg" or "image/jpg" => "image/jpeg",
            "image/png" => "image/png",
            "image/webp" => "image/webp",
            "image/gif" => "image/gif",
            "image/bmp" => "image/bmp",
            _ => null,
        };
    }

    private void LogThrottled(string key, string message)
    {
        var now = Environment.TickCount64;
        if (_lastLoggedAt.TryGetValue(key, out var last) && now - last < 15_000) return;
        _lastLoggedAt[key] = now;
        _log(message);
    }
}
