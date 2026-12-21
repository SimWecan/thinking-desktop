using System.Net.Http;
using System.Text.Json;
using Microsoft.Web.WebView2.WinForms;

namespace ThinkingDesktopWallpaper;

internal sealed class EndpointMonitor : IDisposable
{
    private sealed record Endpoint(int Pid, int ActivePort, [property: System.Text.Json.Serialization.JsonRequired] long Epoch)
    {
        public string Origin => $"http://127.0.0.1:{ActivePort}";
    }

    private sealed record Wallpaper(bool Enabled);
    private sealed record Health(bool Ok, int? ActivePort, long? MigrationEpoch, Wallpaper Wallpaper)
    {
        public bool Matches(Endpoint endpoint) =>
            Ok && (ActivePort == null && MigrationEpoch == null
                ? Wallpaper != null
                : ActivePort == endpoint.ActivePort && MigrationEpoch == endpoint.Epoch);
    }

    private static readonly JsonSerializerOptions Json = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase };
    private readonly System.Windows.Forms.Timer timer = new() { Interval = 1000 };
    private readonly HttpClient client = new(new HttpClientHandler
    {
        AllowAutoRedirect = false, UseCookies = false, UseProxy = false
    }) { Timeout = TimeSpan.FromSeconds(2), MaxResponseContentBufferSize = 1024 * 1024 };

    private readonly string file = FindRuntimeFile();
    private Endpoint current;
    private bool checking;
    private bool disposed;
    private event Action Changed;

    private static string FindRuntimeFile()
    {
        // 安装脚本从 bin/Release/net8.0-windows 启动，工作目录不一定是服务目录。
        for (var dir = new DirectoryInfo(AppContext.BaseDirectory); dir != null; dir = dir.Parent)
        {
            if (File.Exists(Path.Combine(dir.FullName, "server", "index.mjs")))
                return Path.Combine(dir.FullName, "data", "runtime.json");
        }
        return Path.Combine(AppContext.BaseDirectory, "data", "runtime.json");
    }

    private Endpoint Read()
    {
        try
        {
            // 每次重新打开路径，允许 Node 在 Windows 上原子替换公告文件。
            using var stream = File.Open(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            if (stream.Length > 16384) return null;
            var next = JsonSerializer.Deserialize<Endpoint>(stream, Json);
            return next is { Pid: > 0, ActivePort: > 0 and <= 65535, Epoch: >= 0 } ? next : null;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException)
        {
            return null;
        }
    }

    public void Start()
    {
        timer.Tick += async (_, _) => await PollAsync();
        timer.Start();
        _ = PollAsync();
    }

    private async Task PollAsync()
    {
        if (checking || disposed) return;
        var next = Read();
        if (next == null || next == current || (next.Pid == current?.Pid && next.Epoch <= current.Epoch)) return;
        checking = true;
        try
        {
            using var response = await client.GetAsync(next.Origin + "/health");
            if (response.StatusCode != System.Net.HttpStatusCode.OK) return;
            var health = JsonSerializer.Deserialize<Health>(await response.Content.ReadAsByteArrayAsync(), Json);
            if (disposed || health?.Matches(next) != true || Read() != next) return;
            current = next;
            Changed?.Invoke();
        }
        catch (Exception error) when (error is HttpRequestException or OperationCanceledException or JsonException)
        {
            // 旧页面继续显示，下一个周期重试新端口。
        }
        finally { checking = false; }
    }

    public void Attach(WebView2 view, string path)
    {
        if (disposed || view.IsDisposed) return;
        var core = view.CoreWebView2;
        ulong navigation = 0;
        int generation = 0;
        void Navigate()
        {
            if (disposed || current == null || view.IsDisposed) return;
            generation++;
            navigation = 0;
            core.Navigate(current.Origin + path);
        }

        core.Settings.IsBuiltInErrorPageEnabled = false;
        core.NavigationStarting += (_, e) =>
        {
            if (current != null && e.Uri == current.Origin + path) navigation = e.NavigationId;
        };
        core.NavigationCompleted += async (_, e) =>
        {
            if (e.IsSuccess || e.NavigationId != navigation || view.IsDisposed) return;
            var failed = generation;
            await Task.Delay(2000);
            if (generation == failed) Navigate();
        };
        Changed += Navigate;
        view.Disposed += (_, _) => Changed -= Navigate;
        Navigate();
    }

    public void Dispose()
    {
        disposed = true;
        timer.Dispose();
        client.Dispose();
    }
}
