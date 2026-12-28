/**
 * Thinking Desktop — macOS 控制台应用
 * 双击启动的常规窗口应用：加载本机服务的 /console
 * （运行状态 / AI 通道 / 实时日志 / 重启操作），关窗即退出。
 * 由 build-console.sh 编译为 .app。
 */

import Cocoa
import WebKit
import UniformTypeIdentifiers

// 两个 .app 分别由单文件编译。按路径重读，兼容服务晚启动和原子替换文件。
struct RuntimeEndpoint: Decodable, Equatable {
    let pid: Int
    let activePort: Int
    let epoch: Int64
    var origin: String { "http://127.0.0.1:\(activePort)" }

    static let file = Bundle.main.bundleURL.resolvingSymlinksInPath()
        .deletingLastPathComponent().appendingPathComponent("data/runtime.json")
    static func read() -> RuntimeEndpoint? {
        guard let data = try? Data(contentsOf: file),
              let value = try? JSONDecoder().decode(Self.self, from: data),
              value.pid > 0, value.epoch >= 0, (1...65535).contains(value.activePort) else { return nil }
        return value
    }
}

final class EndpointMonitor: NSObject, URLSessionTaskDelegate {
    private(set) var current: RuntimeEndpoint?
    private var checking = false
    private lazy var session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.httpCookieStorage = nil
        config.urlCache = nil
        config.timeoutIntervalForResource = 2
        return URLSession(configuration: config, delegate: self, delegateQueue: .main)
    }()

    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }

    func start(onChange: @escaping () -> Void) {
        let timer = Timer(timeInterval: 1, repeats: true) { _ in self.poll(onChange) }
        RunLoop.main.add(timer, forMode: .common)
        poll(onChange)
    }

    private func poll(_ onChange: @escaping () -> Void) {
        guard !checking, let next = RuntimeEndpoint.read(), next != current else { return }
        if let old = current, old.pid == next.pid, next.epoch <= old.epoch { return }
        checking = true
        session.dataTask(with: URL(string: next.origin + "/health")!) { data, response, _ in
            defer { self.checking = false }
            guard (response as? HTTPURLResponse)?.statusCode == 200, let data = data,
                  let health = try? JSONDecoder().decode(Health.self, from: data),
                  health.matches(next), RuntimeEndpoint.read() == next else { return }
            self.current = next
            onChange()
        }.resume()
    }

    private struct Health: Decodable {
        let ok: Bool
        let activePort: Int?
        let migrationEpoch: Int64?
        let wallpaper: Wallpaper?
        struct Wallpaper: Decodable { let enabled: Bool }

        func matches(_ endpoint: RuntimeEndpoint) -> Bool {
            // 兼容尚未加入端点公告的服务，拒绝仅返回 ok 的其他本地应用。
            if activePort == nil && migrationEpoch == nil { return ok && wallpaper != nil }
            return ok && activePort == endpoint.activePort && migrationEpoch == endpoint.epoch
        }
    }
}
let endpoint = EndpointMonitor()

let app = NSApplication.shared
app.setActivationPolicy(.regular)
// 控制台固定使用 TerraFin 深色外观，避免系统浅色模式把 Vibrancy 渲染成白底白字。
app.appearance = NSAppearance(named: .darkAqua)

// 单实例：重复双击只把已有窗口提到前台，不再开第二个控制台
if let bid = Bundle.main.bundleIdentifier {
    let others = NSRunningApplication.runningApplications(withBundleIdentifier: bid)
        .filter { $0.processIdentifier != getpid() }
    if let first = others.first {
        first.activate(options: [.activateAllWindows])
        exit(0)
    }
}

final class ConsoleWindowDelegate: NSObject, NSWindowDelegate {
    func windowWillClose(_ notification: Notification) {
        NSApp.terminate(nil)
    }
}
let winDelegate = ConsoleWindowDelegate()

final class ConsoleNav: NSObject, WKNavigationDelegate {
    static let shared = ConsoleNav()
    private var navigation: WKNavigation?
    func load(_ wv: WKWebView) {
        guard let current = endpoint.current, let url = URL(string: current.origin + "/console") else { return }
        navigation = wv.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: 30))
    }
    func webView(_ wv: WKWebView, didFail nav: WKNavigation!, withError e: Error) { retry(wv, nav) }
    func webView(_ wv: WKWebView, didFailProvisionalNavigation nav: WKNavigation!, withError e: Error) { retry(wv, nav) }
    /// 外链白名单（https / 系统设置协议）一律交由系统默认浏览器/系统设置打开，不顶掉控制台页面
    func webView(_ wv: WKWebView,
                 decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if let url = navigationAction.request.url {
            let scheme = (url.scheme ?? "").lowercased()
            let host = (url.host ?? "").lowercased()
            if scheme == "x-apple.systempreferences" {
                NSWorkspace.shared.open(url)
                decisionHandler(.cancel)
                return
            }
            if (scheme == "https" || scheme == "http") && host != "127.0.0.1" && host != "localhost" && host != "::1" {
                NSWorkspace.shared.open(url)
                decisionHandler(.cancel)
                return
            }
        }
        decisionHandler(.allow)
    }
    /// WebContent 进程被系统回收：控制台会停在空白/最后一帧，必须显式重载
    func webViewWebContentProcessDidTerminate(_ wv: WKWebView) {
        load(wv)
    }
    /// 服务尚未起来（开机竞态）或网络抖动：2s 后重试，直到加载成功
    private func retry(_ wv: WKWebView, _ nav: WKNavigation?) {
        guard let nav = nav, nav === navigation else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self, weak wv] in
            guard let self = self, let wv = wv, self.navigation === nav else { return }
            self.load(wv)
        }
    }
}

/// 文件选择、原生脚本对话框与外链新窗口。
final class ConsoleUI: NSObject, WKUIDelegate {
    static let shared = ConsoleUI()

    private func present(_ alert: NSAlert, for webView: WKWebView,
                         completion: @escaping (NSApplication.ModalResponse) -> Void) {
        if let window = webView.window {
            alert.beginSheetModal(for: window, completionHandler: completion)
        } else {
            completion(alert.runModal())
        }
    }

    func webView(_ webView: WKWebView,
                 runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping () -> Void) {
        let alert = NSAlert()
        alert.alertStyle = .informational
        alert.messageText = "Thinking Desktop"
        alert.informativeText = message
        alert.addButton(withTitle: "好")
        present(alert, for: webView) { _ in completionHandler() }
    }

    func webView(_ webView: WKWebView,
                 runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping (Bool) -> Void) {
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = "确认操作"
        alert.informativeText = message
        alert.addButton(withTitle: "确定")
        alert.addButton(withTitle: "取消")
        present(alert, for: webView) { response in
            completionHandler(response == .alertFirstButtonReturn)
        }
    }

    func webView(_ webView: WKWebView,
                 createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction,
                 windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = navigationAction.request.url {
            let scheme = (url.scheme ?? "").lowercased()
            if scheme == "https" || scheme == "http" {
                NSWorkspace.shared.open(url)
            }
        }
        return nil
    }

    func webView(_ webView: WKWebView,
                 runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.title = "选择商标动图"
        panel.message = "支持 PNG / GIF / WebP / JPEG，单张不超过 8MB"
        panel.prompt = "导入"
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.allowedContentTypes = [.png, .gif, .webP, .jpeg]
        panel.treatsFilePackagesAsDirectories = false
        // 有窗口时贴成表单，避免面板跑到别的 Space
        let done: (NSApplication.ModalResponse) -> Void = { resp in
            completionHandler(resp == .OK ? panel.urls : nil)
        }
        if let win = webView.window {
            panel.beginSheetModal(for: win, completionHandler: done)
        } else {
            panel.begin(completionHandler: done)
        }
    }
}

/// 窗口标题跟随页面 <title>（中/英切换时一起变），不再写死中文
final class ConsoleTitleObserver: NSObject {
    weak var window: NSWindow?
    override func observeValue(forKeyPath keyPath: String?, of object: Any?,
                               change: [NSKeyValueChangeKey: Any]?, context: UnsafeMutableRawPointer?) {
        guard keyPath == "title", let wv = object as? WKWebView,
              let t = wv.title, !t.isEmpty else { return }
        window?.title = t
    }
}
let titleObserver = ConsoleTitleObserver()

func installMainMenu() {
    let main = NSMenu()
    let appItem = NSMenuItem()
    main.addItem(appItem)
    let appMenu = NSMenu()
    appItem.submenu = appMenu
    appMenu.addItem(withTitle: "关于 Thinking Desktop",
                    action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
    appMenu.addItem(.separator())
    appMenu.addItem(withTitle: "隐藏 Thinking Desktop", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
    appMenu.addItem(.separator())
    appMenu.addItem(withTitle: "退出 Thinking Desktop", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")

    let editItem = NSMenuItem()
    main.addItem(editItem)
    let editMenu = NSMenu(title: "编辑")
    editItem.submenu = editMenu
    for (title, action, key) in [
        ("撤销", Selector(("undo:")), "z"),
        ("重做", Selector(("redo:")), "Z"),
        ("剪切", Selector(("cut:")), "x"),
        ("拷贝", Selector(("copy:")), "c"),
        ("粘贴", Selector(("paste:")), "v"),
        ("全选", Selector(("selectAll:")), "a"),
    ] {
        editMenu.addItem(withTitle: title, action: action, keyEquivalent: key)
    }

    let windowItem = NSMenuItem()
    main.addItem(windowItem)
    let windowMenu = NSMenu(title: "窗口")
    windowItem.submenu = windowMenu
    windowMenu.addItem(withTitle: "关闭", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
    windowMenu.addItem(withTitle: "最小化", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
    windowMenu.addItem(withTitle: "缩放", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
    app.mainMenu = main
    NSApp.windowsMenu = windowMenu
}

let rect = NSRect(x: 0, y: 0, width: 1000, height: 660)
let window = NSWindow(
    contentRect: rect,
    styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
    backing: .buffered,
    defer: false)
window.title = "Thinking Desktop 控制台"
window.titleVisibility = .hidden
window.titlebarAppearsTransparent = true
window.isMovableByWindowBackground = false
window.tabbingMode = .disallowed
window.backgroundColor = .clear
window.isOpaque = false
window.minSize = NSSize(width: 720, height: 460)
window.center()
window.delegate = winDelegate

let material = NSVisualEffectView(frame: rect)
material.autoresizingMask = [.width, .height]
material.material = .underWindowBackground
material.blendingMode = .behindWindow
material.state = .active
window.contentView = material

let cfg = WKWebViewConfiguration()
cfg.applicationNameForUserAgent = "ThinkingDesktopConsole/261228"
let hostClass = WKUserScript(source: """
    (() => {
      const apply = () => document.documentElement?.classList.add('td-macos-console');
      apply();
      document.addEventListener('DOMContentLoaded', apply, { once: true });
    })();
    """, injectionTime: .atDocumentStart, forMainFrameOnly: true)
cfg.userContentController.addUserScript(hostClass)
let wv = WKWebView(frame: material.bounds, configuration: cfg)
wv.autoresizingMask = [.width, .height]
wv.setValue(false, forKey: "drawsBackground")
if #available(macOS 12.0, *) { wv.underPageBackgroundColor = .clear }
wv.navigationDelegate = ConsoleNav.shared
wv.uiDelegate = ConsoleUI.shared
titleObserver.window = window
wv.addObserver(titleObserver, forKeyPath: "title", options: [.new], context: nil)
material.addSubview(wv)
// 控制台每次打开都向服务端重新取页面，确保拿到最新 td_token Cookie
endpoint.start { ConsoleNav.shared.load(wv) }

installMainMenu()
window.makeKeyAndOrderFront(nil)
app.activate(ignoringOtherApps: true)
app.run()
