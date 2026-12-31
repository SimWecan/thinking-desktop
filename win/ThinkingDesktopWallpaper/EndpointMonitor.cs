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
        // 兼容 bin/Release 与 bin/tray/Release 等多级输出目录，优先向上定位包含 server/index.mjs 的安装根。
        for (var dir = new DirectoryInfo(AppContext.BaseDirectory); dir != null; dir = dir.Parent)
        {
            if (File.Exists(Path.Combine(dir.FullName, "server", "index.mjs")))
                return Path.Combine(dir.FullName, "data", "runtime.json");
        }
        if (File.Exists(Path.Combine(Environment.CurrentDirectory, "server", "index.mjs")))
            return Path.Combine(Environment.CurrentDirectory, "data", "runtime.json");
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

    /// <summary>
    /// 把 WebView 绑定到当前端点。渲染进程失败时重新导航；浏览器进程退出时
    /// 调用宿主的重建工厂，因为失效的 CoreWebView2 不能靠 Reload 恢复。
    /// </summary>
    public void Attach(WebView2 view, string path, Func<Task<WebView2>> recreateView = null)
    {
        if (disposed || view.IsDisposed) return;
        var core = view.CoreWebView2;
        ulong navigation = 0;
        int generation = 0;
        bool recovering = false;

        void Navigate()
        {
            if (disposed || current == null || view.IsDisposed) return;
            generation++;
            navigation = 0;
            try { core.Navigate(current.Origin + path); }
            catch (InvalidOperationException) { /* 控件正销毁；由 Disposed 清理订阅 */ }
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
        core.ProcessFailed += async (_, e) =>
        {
            if (disposed || view.IsDisposed || recovering) return;
            if (e.ProcessFailedKind != Microsoft.Web.WebView2.Core.CoreWebView2ProcessFailedKind.BrowserProcessExited)
            {
                // 渲染进程退出、无响应或崩溃：回到当前端点，保留端点热迁移语义。
                Navigate();
                return;
            }

            if (recreateView == null) return;
            recovering = true;
            generation++; // 使旧页面尚未完成的导航/重试立即失效。
            while (!disposed && !view.IsDisposed)
            {
                try
                {
                    // 宿主负责创建、初始化并 Attach 新控件，再 Dispose 旧控件。
                    // 成功后旧视图 Disposed 会退订本次闭包，因此无需额外恢复动作。
                    var replacement = await recreateView();
                    if (replacement != null && !replacement.IsDisposed) return;
                }
                catch
                {
                    // WebView2 Runtime 尚未可用或窗口正在切换；有界退避后重试。
                }
                try { await Task.Delay(2000); }
                catch (OperationCanceledException) { return; }
            }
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
