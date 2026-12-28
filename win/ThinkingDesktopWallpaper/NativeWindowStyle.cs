using System.Runtime.InteropServices;

namespace ThinkingDesktopWallpaper;

internal enum NativeBackdrop
{
    Mica = 2,       // DWMSBT_MAINWINDOW
    Acrylic = 3,    // DWMSBT_TRANSIENTWINDOW
}

/// Win11 DWM 材质与深色标题栏。旧系统或 DWM 拒绝请求时保留 WinForms 的纯黑回退。
internal static class NativeWindowStyle
{
    private const int DwmwaUseImmersiveDarkMode = 20;
    private const int DwmwaUseImmersiveDarkModeBefore20H1 = 19;
    private const int DwmwaSystemBackdropType = 38;

    public static void Apply(Form form, NativeBackdrop backdrop)
    {
        ArgumentNullException.ThrowIfNull(form);
        form.BackColor = Color.Black;
        form.HandleCreated += (_, _) => ApplyCore(form.Handle, backdrop);
        if (form.IsHandleCreated) ApplyCore(form.Handle, backdrop);
    }

    private static void ApplyCore(IntPtr handle, NativeBackdrop backdrop)
    {
        if (handle == IntPtr.Zero) return;
        var enabled = 1;
        if (DwmSetWindowAttribute(handle, DwmwaUseImmersiveDarkMode, ref enabled, sizeof(int)) < 0)
        {
            DwmSetWindowAttribute(handle, DwmwaUseImmersiveDarkModeBefore20H1, ref enabled, sizeof(int));
        }

        if (!OperatingSystem.IsWindowsVersionAtLeast(10, 0, 22000)) return;
        var value = (int)backdrop;
        DwmSetWindowAttribute(handle, DwmwaSystemBackdropType, ref value, sizeof(int));
    }

    [DllImport("dwmapi.dll", PreserveSig = true)]
    private static extern int DwmSetWindowAttribute(
        IntPtr window, int attribute, ref int value, int valueSize);
}
