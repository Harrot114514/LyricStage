using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;

namespace LyricStage.SmtcBridge;

internal static class JsonOutput
{
    private static readonly JsonWriterOptions WriterOptions = new()
    {
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
        Indented = false,
    };

    internal static string Snapshot(SnapshotResult snapshot, bool once, string version)
    {
        using var buffer = new MemoryStream();
        using (var w = new Utf8JsonWriter(buffer, WriterOptions))
        {
            w.WriteStartObject();
            w.WriteString("type", "snapshot");
            w.WriteBoolean("once", once);
            w.WriteNumber("updatedAt", snapshot.UpdatedAt);
            w.WriteString("bridgeVersion", version);

            w.WriteStartArray("sessions");
            foreach (var s in snapshot.Sessions)
            {
                w.WriteStartObject();
                w.WriteString("appId", s.AppId);
                w.WriteString("appName", s.AppName);
                if (s.ProviderHint == null) w.WriteNull("providerHint");
                else w.WriteString("providerHint", s.ProviderHint);
                w.WriteString("title", s.Title);
                w.WriteString("artist", s.Artist);
                w.WriteString("album", s.Album);
                if (s.IncludeAlbumArt)
                {
                    if (s.AlbumArt == null) w.WriteNull("albumArt");
                    else w.WriteString("albumArt", s.AlbumArt);
                }
                w.WriteString("status", s.Status);
                w.WriteNumber("positionMs", s.PositionMs);
                w.WriteNumber("durationMs", s.DurationMs);
                w.WriteString("sourceAppId", s.SourceAppId);
                w.WriteNumber("updatedAt", s.UpdatedAt);
                w.WriteEndObject();
            }
            w.WriteEndArray();

            w.WriteStartArray("windows");
            foreach (var win in snapshot.Windows)
            {
                w.WriteStartObject();
                w.WriteString("appId", win.AppId);
                w.WriteString("appName", win.AppName);
                if (win.ProviderHint == null) w.WriteNull("providerHint");
                else w.WriteString("providerHint", win.ProviderHint);
                w.WriteString("windowTitle", win.WindowTitle);
                w.WriteString("title", win.Title);
                w.WriteString("artist", win.Artist);
                w.WriteEndObject();
            }
            w.WriteEndArray();

            WriteNeteaseMemory(w, snapshot.NeteaseMemory);

            w.WriteEndObject();
        }
        return Encoding.UTF8.GetString(buffer.ToArray());
    }

    private static void WriteNeteaseMemory(Utf8JsonWriter w, NeteaseMemorySample memory)
    {
        w.WriteStartObject("neteaseMemory");
        w.WriteBoolean("available", memory.Available);
        if (memory.RawSeconds.HasValue) w.WriteNumber("rawSeconds", memory.RawSeconds.Value);
        else w.WriteNull("rawSeconds");
        if (memory.PositionMs.HasValue) w.WriteNumber("positionMs", memory.PositionMs.Value);
        else w.WriteNull("positionMs");
        if (memory.Playing.HasValue) w.WriteBoolean("playing", memory.Playing.Value);
        else w.WriteNull("playing");
        if (memory.Reason == null) w.WriteNull("reason");
        else w.WriteString("reason", memory.Reason);
        if (memory.SecondaryRawSeconds.HasValue) w.WriteNumber("secondaryRawSeconds", memory.SecondaryRawSeconds.Value);
        else w.WriteNull("secondaryRawSeconds");
        if (memory.ProcessId.HasValue) w.WriteNumber("processId", memory.ProcessId.Value);
        else w.WriteNull("processId");
        if (memory.TargetAddress == null) w.WriteNull("targetAddress");
        else w.WriteString("targetAddress", memory.TargetAddress);
        if (memory.ModuleBase == null) w.WriteNull("moduleBase");
        else w.WriteString("moduleBase", memory.ModuleBase);
        if (memory.TargetOffset == null) w.WriteNull("targetOffset");
        else w.WriteString("targetOffset", memory.TargetOffset);
        w.WriteBoolean("cached", memory.Cached);
        if (memory.HitCount.HasValue) w.WriteNumber("hitCount", memory.HitCount.Value);
        else w.WriteNull("hitCount");
        w.WriteEndObject();
    }

    internal static string Error(string code, string message, long updatedAt)
    {
        using var buffer = new MemoryStream();
        using (var w = new Utf8JsonWriter(buffer, WriterOptions))
        {
            w.WriteStartObject();
            w.WriteString("type", "error");
            w.WriteString("code", code);
            w.WriteString("message", message);
            w.WriteNumber("updatedAt", updatedAt);
            w.WriteEndObject();
        }
        return Encoding.UTF8.GetString(buffer.ToArray());
    }

    internal static string Info(string key, string value, string version)
    {
        using var buffer = new MemoryStream();
        using (var w = new Utf8JsonWriter(buffer, WriterOptions))
        {
            w.WriteStartObject();
            w.WriteString("type", "info");
            w.WriteString(key, value);
            w.WriteString("bridgeVersion", version);
            w.WriteEndObject();
        }
        return Encoding.UTF8.GetString(buffer.ToArray());
    }
}
