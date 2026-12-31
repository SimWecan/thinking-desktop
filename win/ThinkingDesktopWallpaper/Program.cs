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
    static void Main(string[] args)
    {
        var exeName = Path.GetFileNameWithoutExtension(Application.ExecutablePath);
        var consoleOnly = args.Contains("--console", StringComparer.OrdinalIgnoreCase);
        var trayOnly = !consoleOnly && (
            args.Contains("--tray", StringComparer.OrdinalIgnoreCase) ||
            string.Equals(exeName, "ThinkingDesktopTray", StringComparison.OrdinalIgnoreCase));

        // 控制台、纯托盘与壁纸三种宿主各自维护独立单实例互斥体，避免互相阻塞或重复渲染。
        var mutexName = consoleOnly
            ? @"Local\ThinkingDesktopConsole"
            : trayOnly
                ? @"Local\ThinkingDesktopTray"
                : @"Local\ThinkingDesktopWallpaper";
        using var singleInstance = new Mutex(true, mutexName, out var createdNew);
        if (!createdNew) return;

        ApplicationConfiguration.Initialize();

        using var endpoints = new EndpointMonitor();
        if (consoleOnly)
        {
            using var consoleApp = new ConsoleForm(endpoints);
            endpoints.Start();
            Application.Run(consoleApp);
            return;
        }

        if (trayOnly)
        {
            RunTrayOnly(endpoints);
            return;
        }

        var walls = new List<WallForm>();
        ConsoleForm console = null;

        void ShowConsole()
        {
            if (console == null || console.IsDisposed)
            {
                console = new ConsoleForm(endpoints);
                console.Show();
            }
            else
            {
                console.Show();
                if (console.WindowState == FormWindowState.Minimized) console.WindowState = FormWindowState.Normal;
                console.Activate();
            }
        }

        void BuildWalls()
        {
            foreach (var old in walls)
            {
                try { old.Close(); old.Dispose(); } catch { }
            }
            walls.Clear();
            var idx = 0;
            foreach (var screen in Screen.AllScreens)
            {
                var deviceName = screen.DeviceName;
                var role = idx == 0 ? "primary" : "secondary";
                var screenIdx = idx++;
                var w = new WallForm
                {
                    FormBorderStyle = FormBorderStyle.None,
                    StartPosition = FormStartPosition.Manual,
                    Bounds = screen.Bounds,
                    BackColor = Color.Black,
                    Tag = deviceName,
                    ShowInTaskbar = false,
                    TopMost = false,
                };
                var v = new WebView2 { Dock = DockStyle.Fill, DefaultBackgroundColor = Color.Black };

                async Task InitializeWallView(WebView2 target)
                {
                    await target.EnsureCoreWebView2Async();
                    endpoints.Attach(target, $"/wall?screen={screenIdx}&role={role}", RecreateWallView);
                }

                async Task<WebView2> RecreateWallView()
                {
                    if (w.IsDisposed || w.Disposing) return null;
                    var next = new WebView2 { Dock = DockStyle.Fill, DefaultBackgroundColor = Color.Black };
                    w.Controls.Add(next);
                    next.BringToFront();
                    try
                    {
                        await InitializeWallView(next);
                    }
                    catch
                    {
                        w.Controls.Remove(next);
                        next.Dispose();
                        throw;
                    }
                    if (w.IsDisposed || w.Disposing)
                    {
                        next.Dispose();
                        return null;
                    }
                    var previous = v;
                    v = next;
                    if (previous != null && !previous.IsDisposed)
                    {
                        w.Controls.Remove(previous);
                        previous.Dispose();
                    }
                    return next;
                }

                w.Controls.Add(v);
                var wallStarted = false;
                w.Shown += async (_, _) =>
                {
                    if (wallStarted) return;
                    wallStarted = true;
                    Win32.PlaceWall(w.Handle, deviceName);
                    await InitializeWallView(v);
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
            TopMost = false,
            BackColor = KEY,
            TransparencyKey = KEY,
        };
        var trayView = new WebView2 { Dock = DockStyle.Fill, DefaultBackgroundColor = KEY };

        void OnTrayMessage(object sender, Microsoft.Web.WebView2.Core.CoreWebView2WebMessageReceivedEventArgs e)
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
        }

        async Task InitializeTrayView(WebView2 target)
        {
            await target.EnsureCoreWebView2Async();
            // 页面通过 chrome.webview.postMessage({height}) 上报内容高度，窗口跟着伸缩
            target.CoreWebView2.WebMessageReceived += OnTrayMessage;
            endpoints.Attach(target, "/tray.html", RecreateTrayView);
        }

        async Task<WebView2> RecreateTrayView()
        {
            if (tray.IsDisposed || tray.Disposing) return null;
            var next = new WebView2 { Dock = DockStyle.Fill, DefaultBackgroundColor = KEY };
            tray.Controls.Add(next);
            next.BringToFront();
            try
            {
                await InitializeTrayView(next);
            }
            catch
            {
                tray.Controls.Remove(next);
                next.Dispose();
                throw;
            }
            if (tray.IsDisposed || tray.Disposing)
            {
                next.Dispose();
                return null;
            }
            var previous = trayView;
            trayView = next;
            if (previous != null && !previous.IsDisposed)
            {
                tray.Controls.Remove(previous);
                previous.Dispose();
            }
            return next;
        }

        tray.Controls.Add(trayView);
        tray.Load += async (_, _) => await InitializeTrayView(trayView);

        // 系统通知区提供可发现的控制台入口；网页 Tray 继续保持纯透明、只显示厂商图标。
        using var trayMenu = new ContextMenuStrip();
        trayMenu.Items.Add("打开控制台", null, (_, _) => ShowConsole());
        trayMenu.Items.Add(new ToolStripSeparator());
        trayMenu.Items.Add("退出", null, (_, _) => Application.Exit());
        using var notifyIcon = new NotifyIcon
        {
            Text = "Thinking Desktop",
            Icon = Win32.LoadBrandIcon(),
            ContextMenuStrip = trayMenu,
            Visible = true,
        };
        notifyIcon.DoubleClick += (_, _) => ShowConsole();
        tray.ContextMenuStrip = trayMenu;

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

        // 保活：周期性校准物理像素边界与桌面层级（多屏 DPI 变化或桌面重建时自愈，不打断用户前台应用）
        var keep = new System.Windows.Forms.Timer { Interval = 5000 };
        keep.Tick += (_, _) =>
        {
            foreach (var w in walls)
            {
                if (w.IsDisposed || !w.IsHandleCreated) continue;
                Win32.PlaceWall(w.Handle, w.Tag as string ?? "");
            }
        };
        keep.Start();

        tray.Show();
        endpoints.Start();
        Application.Run();
    }

    /// 纯托盘模式（--tray 或独立编译的 ThinkingDesktopTray.exe）：
    /// 不建 WallForm 壁纸窗与 TrayForm 桌面悬浮窗，仅驻留系统通知区图标；
    /// 双击/右键打开控制台，点 × 隐藏回托盘，复用 EndpointMonitor 自动重连。
    private static void RunTrayOnly(EndpointMonitor endpoints)
    {
        ConsoleForm console = null;
        var exiting = false;

        void ShowConsole()
        {
            if (console == null || console.IsDisposed)
            {
                console = new ConsoleForm(endpoints);
                console.FormClosing += (_, e) =>
                {
                    if (!exiting && e.CloseReason == CloseReason.UserClosing)
                    {
                        e.Cancel = true;
                        console.Hide();
                    }
                };
                console.Show();
            }
            else
            {
                console.Show();
                if (console.WindowState == FormWindowState.Minimized) console.WindowState = FormWindowState.Normal;
                console.Activate();
                console.BringToFront();
            }
        }

        using var trayMenu = new ContextMenuStrip();
        using var notifyIcon = new NotifyIcon
        {
            Text = "Thinking Desktop",
            Icon = Win32.LoadBrandIcon(),
            ContextMenuStrip = trayMenu,
            Visible = true,
        };

        void ExitTray()
        {
            exiting = true;
            notifyIcon.Visible = false;
            if (console != null && !console.IsDisposed)
            {
                try { console.Close(); console.Dispose(); } catch { }
                console = null;
            }
            Application.Exit();
        }

        trayMenu.Items.Add("打开控制台", null, (_, _) => ShowConsole());
        trayMenu.Items.Add(new ToolStripSeparator());
        trayMenu.Items.Add("退出", null, (_, _) => ExitTray());
        notifyIcon.DoubleClick += (_, _) => ShowConsole();

        endpoints.Start();
        Application.Run();
    }
}

// ---------- 壁纸窗口：点击穿透 + 置底 ----------
class WallForm : Form
{
    const int WS_EX_TOOLWINDOW = 0x80, WS_EX_TRANSPARENT = 0x20;
    const int WM_NCHITTEST = 0x0084, HTTRANSPARENT = -1;
    protected override CreateParams CreateParams
    {
        get
        {
            var cp = base.CreateParams;
            cp.ExStyle |= WS_EX_TOOLWINDOW | WS_EX_TRANSPARENT;
            return cp;
        }
    }
    // 壁纸窗口永不抢占前台应用焦点
    protected override bool ShowWithoutActivation => true;
    // WebView2 是独立子 HWND，不支持宿主 WS_EX_LAYERED；用 HTTRANSPARENT 实现真正鼠标穿透
    protected override void WndProc(ref Message m)
    {
        if (m.Msg == WM_NCHITTEST)
        {
            m.Result = new IntPtr(HTTRANSPARENT);
            return;
        }
        base.WndProc(ref m);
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
    const uint SWP_NOMOVE = 0x2, SWP_NOSIZE = 0x1, SWP_NOACTIVATE = 0x10, SWP_NOZORDER = 0x4;
    const uint SMTO_NORMAL = 0x0;

    delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll")]
    static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
    [DllImport("user32.dll", SetLastError = true)]
    static extern IntPtr FindWindow(string lpClassName, string lpWindowName);
    [DllImport("user32.dll", SetLastError = true)]
    static extern IntPtr FindWindowEx(IntPtr parentHandle, IntPtr childAfter, string className, string windowTitle);
    [DllImport("user32.dll")]
    static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam, uint fuFlags, uint uTimeout, out IntPtr lpdwResult);
    [DllImport("user32.dll")]
    static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
    [DllImport("user32.dll")]
    static extern IntPtr SetParent(IntPtr hWndChild, IntPtr hWndNewParent);

    public static void ToBottom(IntPtr handle) =>
        SetWindowPos(handle, HWND_BOTTOM, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);

    public static Icon LoadBrandIcon()
    {
        try
        {
            var exe = Application.ExecutablePath;
            if (!string.IsNullOrEmpty(exe))
            {
                var icon = Icon.ExtractAssociatedIcon(exe);
                if (icon != null) return icon;
            }
        }
        catch { }
        return (Icon)SystemIcons.Application.Clone();
    }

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

    [StructLayout(LayoutKind.Sequential)]
    public struct POINT { public int X, Y; }
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct MONITORINFOEX
    {
        public int cbSize;
        public RECT rcMonitor;
        public RECT rcWork;
        public uint dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
        public string szDevice;
    }

    delegate bool MonitorEnumProc(IntPtr hMonitor, IntPtr hdcMonitor, ref RECT lprcMonitor, IntPtr dwData);
    [DllImport("user32.dll")]
    static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr lprcClip, MonitorEnumProc lpfnEnum, IntPtr dwData);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern bool GetMonitorInfo(IntPtr hMonitor, ref MONITORINFOEX lpmi);
    [DllImport("user32.dll")]
    static extern bool GetClientRect(IntPtr hWnd, out RECT lpRect);
    [DllImport("user32.dll")]
    static extern bool ClientToScreen(IntPtr hWnd, ref POINT lpPoint);
    [DllImport("user32.dll")]
    static extern IntPtr GetParent(IntPtr hWnd);
    [DllImport("user32.dll")]
    static extern IntPtr SetThreadDpiAwarenessContext(IntPtr dwNewDpiContext);

    static readonly IntPtr DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = new(-4);

    /// Win32 物理像素显示器矩形（不受进程 DPI 缩放影响，多屏负坐标亦准确）
    public static Rectangle GetPhysicalMonitorBounds(string deviceName)
    {
        Rectangle found = Rectangle.Empty;
        EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, (IntPtr hMon, IntPtr hdc, ref RECT rcMon, IntPtr lParam) =>
        {
            var info = new MONITORINFOEX { cbSize = Marshal.SizeOf<MONITORINFOEX>() };
            if (GetMonitorInfo(hMon, ref info) &&
                (string.IsNullOrEmpty(deviceName) || string.Equals(info.szDevice, deviceName, StringComparison.OrdinalIgnoreCase)))
            {
                var r = info.rcMonitor;
                found = new Rectangle(r.Left, r.Top, r.Right - r.Left, r.Bottom - r.Top);
                return false;
            }
            return true;
        }, IntPtr.Zero);
        if (found.Width > 0 && found.Height > 0) return found;

        // 回退：主显示器物理矩形
        EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, (IntPtr hMon, IntPtr hdc, ref RECT rcMon, IntPtr lParam) =>
        {
            var info = new MONITORINFOEX { cbSize = Marshal.SizeOf<MONITORINFOEX>() };
            if (GetMonitorInfo(hMon, ref info) && info.dwFlags == 1 /* MONITORINFOF_PRIMARY */)
            {
                var r = info.rcMonitor;
                found = new Rectangle(r.Left, r.Top, r.Right - r.Left, r.Bottom - r.Top);
                return false;
            }
            return true;
        }, IntPtr.Zero);
        return found.Width > 0 ? found : new Rectangle(0, 0, 1920, 1080);
    }

    /// 把壁纸窗口放入桌面层（优先 WorkerW 子窗口，回退 HWND_BOTTOM）并按物理像素铺满对应显示器。
    /// 切到 PerMonitorV2 线程上下文再调用 SetWindowPos，避免 125%/150% DPI 下 DIP 被当物理像素导致窗口只有 2/3 大小。
    public static IntPtr PlaceWall(IntPtr handle, string deviceName)
    {
        if (handle == IntPtr.Zero) return IntPtr.Zero;
        var prev = SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        try
        {
            var bounds = GetPhysicalMonitorBounds(deviceName);
            var ww = FindWorkerW();
            if (ww != IntPtr.Zero)
            {
                if (GetParent(handle) != ww) SetParent(handle, ww);
                var origin = new POINT();
                ClientToScreen(ww, ref origin);
                SetWindowPos(handle, IntPtr.Zero,
                    bounds.X - origin.X, bounds.Y - origin.Y,
                    bounds.Width, bounds.Height,
                    SWP_NOACTIVATE | SWP_NOZORDER);
                return ww;
            }
            if (GetParent(handle) != IntPtr.Zero) SetParent(handle, IntPtr.Zero);
            SetWindowPos(handle, HWND_BOTTOM, bounds.X, bounds.Y, bounds.Width, bounds.Height, SWP_NOACTIVATE);
            return IntPtr.Zero;
        }
        finally
        {
            if (prev != IntPtr.Zero) SetThreadDpiAwarenessContext(prev);
        }
    }
}
