using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace ThinkingDesktopWallpaper;

/// Windows 独立控制台：系统标题栏 + Mica 材质，页面仍由同一份 /console 提供。
internal sealed class ConsoleForm : Form
{
    private const string HostClassScript = """
        (() => {
          const apply = () => document.documentElement?.classList.add('td-windows-console');
          apply();
          document.addEventListener('DOMContentLoaded', apply, { once: true });
        })();
        """;

    private readonly EndpointMonitor endpoints;
    private WebView2 view;

    public ConsoleForm(EndpointMonitor endpoints)
    {
        this.endpoints = endpoints;
        Text = "Thinking Desktop 控制台";
        StartPosition = FormStartPosition.CenterScreen;
        ClientSize = new Size(1000, 660);
        MinimumSize = new Size(720, 460);
        FormBorderStyle = FormBorderStyle.Sizable;
        MaximizeBox = true;
        ShowInTaskbar = true;
        BackColor = Color.Black;
        ForeColor = Color.White;
        NativeWindowStyle.Apply(this, NativeBackdrop.Mica);

        Load += async (_, _) => await InitializeAsync();
        FormClosed += (_, _) => DisposeView();
    }

    private WebView2 CreateView()
    {
        return new WebView2
        {
            Dock = DockStyle.Fill,
            DefaultBackgroundColor = Color.Transparent,
        };
    }

    private async Task InitializeAsync()
    {
        if (view != null || IsDisposed) return;
        var next = CreateView();
        Controls.Add(next);
        await PrepareViewAsync(next);
        if (IsDisposed)
        {
            next.Dispose();
            return;
        }
        view = next;
        endpoints.Attach(next, "/console", RecreateViewAsync);
    }

    private async Task PrepareViewAsync(WebView2 target)
    {
        await target.EnsureCoreWebView2Async();
        var core = target.CoreWebView2;
        core.Settings.IsStatusBarEnabled = false;
        core.Settings.AreDefaultScriptDialogsEnabled = false;
        core.ScriptDialogOpening += OnScriptDialogOpening;
        await core.AddScriptToExecuteOnDocumentCreatedAsync(HostClassScript);
    }

    /// 浏览器进程退出后必须更换 WebView2 控件；旧控件只 Reload 无法恢复。
    private async Task<WebView2> RecreateViewAsync()
    {
        if (IsDisposed || Disposing) return null;
        var next = CreateView();
        Controls.Add(next);
        next.BringToFront();
        try
        {
            await PrepareViewAsync(next);
        }
        catch
        {
            Controls.Remove(next);
            next.Dispose();
            throw;
        }
        if (IsDisposed || Disposing)
        {
            next.Dispose();
            return null;
        }

        var previous = view;
        view = next;
        endpoints.Attach(next, "/console", RecreateViewAsync);
        if (previous != null && !previous.IsDisposed)
        {
            Controls.Remove(previous);
            previous.Dispose();
        }
        return next;
    }

    private void OnScriptDialogOpening(object sender, CoreWebView2ScriptDialogOpeningEventArgs args)
    {
        switch (args.Kind)
        {
            case CoreWebView2ScriptDialogKind.Alert:
                MessageBox.Show(this, args.Message, Text, MessageBoxButtons.OK, MessageBoxIcon.Information);
                args.Accept();
                break;
            case CoreWebView2ScriptDialogKind.Confirm:
            case CoreWebView2ScriptDialogKind.Beforeunload:
                if (MessageBox.Show(this, args.Message, Text, MessageBoxButtons.OKCancel,
                        MessageBoxIcon.Warning) == DialogResult.OK)
                {
                    args.Accept();
                }
                break;
            case CoreWebView2ScriptDialogKind.Prompt:
                using (var prompt = new NativePromptDialog(args.Message, args.DefaultText))
                {
                    if (prompt.ShowDialog(this) == DialogResult.OK)
                    {
                        args.ResultText = prompt.Value;
                        args.Accept();
                    }
                }
                break;
        }
    }

    private void DisposeView()
    {
        if (view == null || view.IsDisposed) return;
        view.Dispose();
        view = null;
    }
}

/// Web 页面 prompt() 的原生替代；与 alert/confirm 一样在 WebView 回调内同步完成。
internal sealed class NativePromptDialog : Form
{
    private readonly TextBox input;

    public string Value => input.Text;

    public NativePromptDialog(string message, string defaultText)
    {
        Text = "Thinking Desktop";
        StartPosition = FormStartPosition.CenterParent;
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        MinimizeBox = false;
        ShowInTaskbar = false;
        ClientSize = new Size(460, 172);
        BackColor = Color.Black;
        ForeColor = Color.White;
        NativeWindowStyle.Apply(this, NativeBackdrop.Acrylic);

        var label = new Label
        {
            Dock = DockStyle.Top,
            Height = 72,
            Padding = new Padding(16, 16, 16, 4),
            Text = message,
            AutoEllipsis = true,
        };
        input = new TextBox
        {
            Dock = DockStyle.Top,
            Margin = new Padding(16, 4, 16, 4),
            Text = defaultText ?? string.Empty,
            BackColor = Color.FromArgb(20, 20, 22),
            ForeColor = Color.White,
            BorderStyle = BorderStyle.FixedSingle,
        };
        var buttons = new FlowLayoutPanel
        {
            Dock = DockStyle.Bottom,
            Height = 54,
            FlowDirection = FlowDirection.RightToLeft,
            Padding = new Padding(12),
            BackColor = Color.Transparent,
        };
        var ok = new Button { Text = "确定", DialogResult = DialogResult.OK, Width = 88, Height = 30 };
        var cancel = new Button { Text = "取消", DialogResult = DialogResult.Cancel, Width = 88, Height = 30 };
        buttons.Controls.Add(ok);
        buttons.Controls.Add(cancel);
        Controls.Add(input);
        Controls.Add(buttons);
        Controls.Add(label);
        AcceptButton = ok;
        CancelButton = cancel;
    }
}
