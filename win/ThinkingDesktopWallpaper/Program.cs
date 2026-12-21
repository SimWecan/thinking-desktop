// Thinking Desktop — Windows 宿主
// 壁纸窗口：WebView2 加载 /wall，置于桌面图标下层（HWND_BOTTOM）、点击穿透；
// 托盘窗口：右上角可展开浮窗加载 /tray，接收点击。
// 数据服务（node server）需先启动：install.ps1 会配置登录自启。

using System.Runtime.InteropServices;
using System.Threading;
using Microsoft.Web.WebView2.WinForms;
using Microsoft.Win32;

namespace ThinkingDesktopWallpaper;

internal static class Program
{
    [STAThread]
    static void Main()
    {
        // 单实例守卫：防止计划任务自启与手动启动叠出双层壁纸与重复托盘
        using var singleInstance = new Mutex(true, @"Local\ThinkingDesktopWallpaper", out var createdNew);
        if (!createdNew) return;

        ApplicationConfiguration.Initialize();

        using var endpoints = new EndpointMonitor();
        var walls = new List<WallForm>();
        var workerW = Win32.FindWorkerW();

        void BuildWalls()
        {
            foreach (var old in walls)
            {
                try { old.Close(); old.Dispose(); } catch { }
            }
            walls.Clear();
            workerW = Win32.FindWorkerW();
            var idx = 0;
            foreach (var screen in Screen.AllScreens)
            {
                var role = idx == 0 ? "primary" : "secondary";
                var screenIdx = idx++;
                var w = new WallForm
                {
                    FormBorderStyle = FormBorderStyle.None,
                    StartPosition = FormStartPosition.Manual,
                    Bounds = screen.Bounds,
                    ShowInTaskbar = false,
                    TopMost = false,
                };
                var v = new WebView2 { Dock = DockStyle.Fill, DefaultBackgroundColor = Color.Black };
                w.Controls.Add(v);
                w.Load += async (_, _) =>
                {
                    if (workerW != IntPtr.Zero)
                    {
                        Win32.AttachToWorkerW(w.Handle, workerW, screen.Bounds);
                    }
                    else
                    {
                        Win32.ToBottom(w.Handle);
                    }
                    await v.EnsureCoreWebView2Async();
                    endpoints.Attach(v, $"/wall?screen={screenIdx}&role={role}");
                };
                w.Show();
                walls.Add(w);
            }
        }

        BuildWalls();

        // ---------- 右上角托盘窗口 ----------
        // 透明键用洋红：托盘页的图标里本来就有黑色（Kimi/ChatGPT 的商标），用黑色当透明键会把图标抠出洞
        var KEY = Color.Magenta;
        var tray = new TrayForm
        {
            FormBorderStyle = FormBorderStyle.None,
            StartPosition = FormStartPosition.Manual,
            Bounds = new Rectangle(
                Screen.PrimaryScreen!.WorkingArea.Right - 64 - 10,
                Screen.PrimaryScreen.WorkingArea.Top + 8,
                64, 62),                      // 收起态高度；展开时由页面 postMessage 上报
            ShowInTaskbar = false,
            TopMost = true,
            BackColor = KEY,
            TransparencyKey = KEY,
        };
        var trayView = new WebView2 { Dock = DockStyle.Fill, DefaultBackgroundColor = KEY };
        tray.Controls.Add(trayView);
        tray.Load += async (_, _) =>
        {
            await trayView.EnsureCoreWebView2Async();
            // 页面通过 chrome.webview.postMessage({height}) 上报内容高度，窗口跟着伸缩
            trayView.CoreWebView2.WebMessageReceived += (_, e) =>
            {
                try
                {
                    var json = e.TryGetWebMessageAsString();
                    if (string.IsNullOrWhiteSpace(json)) json = e.WebMessageAsJson;
                    using var doc = System.Text.Json.JsonDocument.Parse(json);
                    if (doc.RootElement.TryGetProperty("height", out var h) && h.TryGetDouble(out var height))
                    {
                        var wa = Screen.FromControl(tray).WorkingArea;
                        var newH = Math.Max(52, Math.Min(640, (int)Math.Round(height)));
                        tray.Bounds = new Rectangle(wa.Right - tray.Width - 10, wa.Top + 8, tray.Width, newH);
                    }
                }
                catch { /* 忽略坏消息 */ }
            };
            endpoints.Attach(trayView, "/tray.html");
        };

        // 屏幕插拔或分辨率变化时重建壁纸并重新贴边托盘
        SystemEvents.DisplaySettingsChanged += (_, _) =>
        {
            if (tray.IsDisposed) return;
            tray.BeginInvoke(() =>
            {
                BuildWalls();
                var wa = Screen.PrimaryScreen!.WorkingArea;
                tray.Bounds = new Rectangle(wa.Right - tray.Width - 10, wa.Top + 8, tray.Width, tray.Height);
            });
        };

        // 保活：未挂入 WorkerW 时周期性拉回桌面层（被其它程序压底时恢复）
        var keep = new System.Windows.Forms.Timer { Interval = 5000 };
        keep.Tick += (_, _) =>
        {
            if (workerW != IntPtr.Zero) return;
            foreach (var w in walls) if (!w.IsDisposed) Win32.ToBottom(w.Handle);
        };
        keep.Start();

        tray.Show();
        endpoints.Start();
        Application.Run();
    }
}

// ---------- 壁纸窗口：点击穿透 + 置底 ----------
class WallForm : Form
{
    const int WS_EX_TOOLWINDOW = 0x80, WS_EX_LAYERED = 0x80000, WS_EX_TRANSPARENT = 0x20;
    protected override CreateParams CreateParams
    {
        get
        {
            var cp = base.CreateParams;
            cp.ExStyle |= WS_EX_TOOLWINDOW | WS_EX_LAYERED | WS_EX_TRANSPARENT;
            return cp;
        }
    }
}

// 托盘窗口：TOOLWINDOW 样式——不出现在 Alt-Tab / 任务切换里
class TrayForm : Form
{
    const int WS_EX_TOOLWINDOW = 0x80;
    protected override CreateParams CreateParams
    {
        get
        {
            var cp = base.CreateParams;
            cp.ExStyle |= WS_EX_TOOLWINDOW;
            return cp;
        }
    }
}

static class Win32
{
    public static readonly IntPtr HWND_BOTTOM = new(1);
    const uint SWP_NOMOVE = 0x2, SWP_NOSIZE = 0x1, SWP_NOACTIVATE = 0x10;
    const uint SMTO_NORMAL = 0x0;

    delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll")]
    static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
    [DllImport("user32.dll", SetLastError = true)]
    static extern IntPtr FindWindow(string? lpClassName, string? lpWindowName);
    [DllImport("user32.dll", SetLastError = true)]
    static extern IntPtr FindWindowEx(IntPtr parentHandle, IntPtr childAfter, string? className, string? windowTitle);
    [DllImport("user32.dll")]
    static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam, uint fuFlags, uint uTimeout, out IntPtr lpdwResult);
    [DllImport("user32.dll")]
    static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
    [DllImport("user32.dll")]
    static extern IntPtr SetParent(IntPtr hWndChild, IntPtr hWndNewParent);

    public static void ToBottom(IntPtr handle) =>
        SetWindowPos(handle, HWND_BOTTOM, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);

    /// 获取桌面图标层背后的 WorkerW（Win10/11 标准壁纸挂载层，避免 Win+D 最小化壁纸）
    public static IntPtr FindWorkerW()
    {
        var progman = FindWindow("Progman", null);
        if (progman == IntPtr.Zero) return IntPtr.Zero;
        SendMessageTimeout(progman, 0x052C, IntPtr.Zero, IntPtr.Zero, SMTO_NORMAL, 1000, out _);
        IntPtr workerw = IntPtr.Zero;
        EnumWindows((tophandle, _) =>
        {
            var shell = FindWindowEx(tophandle, IntPtr.Zero, "SHELLDLL_DefView", null);
            if (shell != IntPtr.Zero)
            {
                workerw = FindWindowEx(IntPtr.Zero, tophandle, "WorkerW", null);
                return false;
            }
            return true;
        }, IntPtr.Zero);
        return workerw;
    }

    public static void AttachToWorkerW(IntPtr wallHandle, IntPtr workerW, Rectangle screenBounds)
    {
        SetParent(wallHandle, workerW);
        // 多屏虚拟桌面可能存在负坐标（副屏在主屏左侧/上方），转成 WorkerW 客户区坐标
        var vs = SystemInformation.VirtualScreen;
        SetWindowPos(
            wallHandle, IntPtr.Zero,
            screenBounds.X - vs.X, screenBounds.Y - vs.Y,
            screenBounds.Width, screenBounds.Height,
            SWP_NOACTIVATE);
    }
}
