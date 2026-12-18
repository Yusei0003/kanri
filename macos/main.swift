// kanri の Mac アプリ本体。
// scripts/install-mac.sh が Mac 上で swiftc を使ってこのファイルを組み立て、kanri.app を作る。
// 中身は「kanri のサーバーを起動し、その画面を専用のウィンドウで表示する」だけの小さなアプリ。
import Cocoa
import WebKit

// どのスレッドからでも読めるよう、設定値は enum の static にまとめる
enum Config {
    static let port = ProcessInfo.processInfo.environment["KANRI_PORT"] ?? "7788"
    static let baseURL = URL(string: "http://localhost:\(port)/")!
}

final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
    let kanriDir: String
    var window: NSWindow!
    var webView: WKWebView!
    var serverReady = false
    var starting = false
    var quitConfirmed = false

    init(kanriDir: String) {
        self.kanriDir = kanriDir
        super.init()
    }

    // MARK: - 起動

    func applicationDidFinishLaunching(_ notification: Notification) {
        buildMenu()
        buildWindow()
        startServer()
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        window.makeKeyAndOrderFront(nil)
        return true
    }

    func buildWindow() {
        let config = WKWebViewConfiguration()
        // 画面の「終了」ボタンからアプリを閉じられるようにする（public/app.js が postMessage する）
        config.userContentController.add(self, name: "kanri")
        webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = self
        webView.uiDelegate = self

        window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1240, height: 860),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.title = "kanri"
        window.minSize = NSSize(width: 480, height: 400)
        window.contentView = webView
        window.delegate = self
        window.center()
        window.setFrameAutosaveName("kanri-main") // 前回の位置と大きさを覚える
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    // scripts/launch.sh にサーバーの起動を任せる（node を探す処理や、起動済みかの確認もそちらにある）
    func startServer() {
        if starting { return }
        starting = true
        serverReady = false
        showMessage("kanri を起動しています…", detail: "")

        let script = (kanriDir as NSString).appendingPathComponent("scripts/launch.sh")
        guard FileManager.default.fileExists(atPath: script) else {
            starting = false
            showMessage("kanri のファイルが見つかりません", detail: "次の場所に kanri がありませんでした。\n\(kanriDir)\n\nkanri のフォルダを移動した場合は、ターミナルで\nsh scripts/install-mac.sh\nをもう一度実行してください。")
            return
        }

        let dir = kanriDir
        let port = Config.port
        DispatchQueue.global(qos: .userInitiated).async {
            let process = Process()
            process.executableURL = URL(fileURLWithPath: "/bin/sh")
            process.arguments = [script]
            var env = ProcessInfo.processInfo.environment
            env["KANRI_DIR"] = dir
            env["KANRI_NO_BROWSER"] = "1" // ブラウザは開かず、このウィンドウで表示する
            env["PORT"] = port
            process.environment = env
            let errorPipe = Pipe()
            process.standardError = errorPipe
            process.standardOutput = FileHandle.nullDevice

            var message = ""
            var ok = false
            do {
                try process.run()
                let data = errorPipe.fileHandleForReading.readDataToEndOfFile()
                process.waitUntilExit()
                message = String(data: data, encoding: .utf8) ?? ""
                ok = process.terminationStatus == 0
            } catch {
                message = error.localizedDescription
            }

            DispatchQueue.main.async {
                self.starting = false
                if ok {
                    self.serverReady = true
                    self.webView.load(URLRequest(url: Config.baseURL))
                } else {
                    self.showMessage("kanri を起動できませんでした", detail: message.trimmingCharacters(in: .whitespacesAndNewlines))
                }
            }
        }
    }

    // 起動中・エラー時の簡単な案内画面
    func showMessage(_ title: String, detail: String) {
        func escape(_ s: String) -> String {
            return s.replacingOccurrences(of: "&", with: "&amp;")
                .replacingOccurrences(of: "<", with: "&lt;")
                .replacingOccurrences(of: ">", with: "&gt;")
        }
        let hint = detail.isEmpty ? "" : "<pre>\(escape(detail))</pre><p class=\"hint\">⌘R でもう一度試します。</p>"
        let html = """
        <!doctype html><html lang="ja"><head><meta charset="utf-8"><style>
        :root { color-scheme: light dark; }
        body { font-family: "Hiragino Sans", system-ui, sans-serif; display: flex; flex-direction: column;
               align-items: center; justify-content: center; height: 90vh; margin: 0; text-align: center; }
        h1 { font-size: 18px; font-weight: 600; }
        pre { text-align: left; white-space: pre-wrap; max-width: 640px; font-size: 12.5px; opacity: .8;
              background: rgba(127,127,127,.12); padding: 12px 16px; border-radius: 8px; }
        .hint { font-size: 12px; opacity: .6; }
        </style></head><body><div style="font-size:40px">🗂️</div><h1>\(escape(title))</h1>\(hint)</body></html>
        """
        webView.loadHTMLString(html, baseURL: nil)
    }

    @objc func reloadPage(_ sender: Any?) {
        if serverReady && webView.url?.host != nil {
            webView.reload()
        } else {
            startServer()
        }
    }

    // MARK: - メニュー（⌘C / ⌘V などのショートカットを効かせるために必要）

    func buildMenu() {
        let main = NSMenu()

        let appItem = NSMenuItem()
        main.addItem(appItem)
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "kanri について", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(NSMenuItem.separator())
        appMenu.addItem(withTitle: "kanri を隠す", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(NSMenuItem.separator())
        appMenu.addItem(withTitle: "kanri を終了", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu

        let editItem = NSMenuItem()
        main.addItem(editItem)
        let editMenu = NSMenu(title: "編集")
        editMenu.addItem(withTitle: "取り消す", action: Selector(("undo:")), keyEquivalent: "z")
        let redo = editMenu.addItem(withTitle: "やり直す", action: Selector(("redo:")), keyEquivalent: "z")
        redo.keyEquivalentModifierMask = [.command, .shift]
        editMenu.addItem(NSMenuItem.separator())
        editMenu.addItem(withTitle: "カット", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "コピー", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "ペースト", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "すべてを選択", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = editMenu

        let viewItem = NSMenuItem()
        main.addItem(viewItem)
        let viewMenu = NSMenu(title: "表示")
        let reload = viewMenu.addItem(withTitle: "再読み込み", action: #selector(reloadPage(_:)), keyEquivalent: "r")
        reload.target = self
        viewItem.submenu = viewMenu

        let windowItem = NSMenuItem()
        main.addItem(windowItem)
        let windowMenu = NSMenu(title: "ウインドウ")
        windowMenu.addItem(withTitle: "しまう", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        windowMenu.addItem(withTitle: "拡大／縮小", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
        windowMenu.addItem(withTitle: "閉じる", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        windowItem.submenu = windowMenu
        NSApp.windowsMenu = windowMenu

        NSApp.mainMenu = main
    }

    // MARK: - ページの移動

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.allow)
            return
        }
        if url.scheme == "about" {
            decisionHandler(.allow)
            return
        }
        let isKanri = (url.host == "localhost" || url.host == "127.0.0.1") && url.port == Int(Config.port)
        if !isKanri {
            // GitHub などの外部ページは、いつものブラウザで開く
            NSWorkspace.shared.open(url)
            decisionHandler(.cancel)
            return
        }
        if url.path == "/api/export.csv" {
            saveDownload(from: url)
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    // target="_blank" のリンク
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = navigationAction.request.url {
            NSWorkspace.shared.open(url)
        }
        return nil
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        // 別のページを読み込み直した・CSV の保存に切り替えた、などの「中断」はエラーではない
        let nsError = error as NSError
        if nsError.code == NSURLErrorCancelled || (nsError.domain == "WebKitErrorDomain" && nsError.code == 102) { return }
        serverReady = false
        showMessage("kanri のサーバーにつながりません", detail: "サーバーが止まった可能性があります。\n\(error.localizedDescription)")
    }

    // 「台帳を出力」の CSV を、保存場所を聞いてから保存する
    func saveDownload(from url: URL) {
        URLSession.shared.dataTask(with: url) { data, _, error in
            DispatchQueue.main.async {
                guard let data = data, error == nil else {
                    self.showAlert("台帳を出力できませんでした", detail: error?.localizedDescription ?? "")
                    return
                }
                let formatter = DateFormatter()
                formatter.dateFormat = "yyyy-MM-dd"
                let panel = NSSavePanel()
                panel.nameFieldStringValue = "アプリ台帳-\(formatter.string(from: Date())).csv"
                panel.directoryURL = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first
                panel.beginSheetModal(for: self.window) { response in
                    guard response == .OK, let dest = panel.url else { return }
                    do {
                        try data.write(to: dest)
                        NSWorkspace.shared.activateFileViewerSelecting([dest])
                    } catch {
                        self.showAlert("保存できませんでした", detail: error.localizedDescription)
                    }
                }
            }
        }.resume()
    }

    // MARK: - alert / confirm / prompt（WKWebView では自前で出さないと何も表示されない）

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: "OK")
        alert.beginSheetModal(for: window) { _ in completionHandler() }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "キャンセル")
        alert.beginSheetModal(for: window) { response in
            completionHandler(response == .alertFirstButtonReturn)
        }
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (String?) -> Void) {
        let alert = NSAlert()
        alert.messageText = prompt
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 380, height: 24))
        field.stringValue = defaultText ?? ""
        alert.accessoryView = field
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "キャンセル")
        alert.beginSheetModal(for: window) { response in
            completionHandler(response == .alertFirstButtonReturn ? field.stringValue : nil)
        }
        alert.window.initialFirstResponder = field
    }

    func showAlert(_ title: String, detail: String) {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = detail
        alert.addButton(withTitle: "OK")
        alert.beginSheetModal(for: window, completionHandler: nil)
    }

    // MARK: - 終了

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        // 画面の「終了」ボタン：確認とサーバーの停止は画面側で済んでいる
        if (message.body as? String) == "quit" {
            quitConfirmed = true
            NSApp.terminate(nil)
        }
    }

    // ウインドウを閉じたらアプリも終了する（キャンセルされたらウインドウを残す）
    func windowShouldClose(_ sender: NSWindow) -> Bool {
        NSApp.terminate(nil)
        return false
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if quitConfirmed || !serverReady { return .terminateNow }
        runningAppNames { names in
            if !names.isEmpty {
                let alert = NSAlert()
                alert.messageText = "kanri を終了します"
                alert.informativeText = "kanri から起動したアプリも停止します:\n" + names.joined(separator: "、")
                alert.addButton(withTitle: "終了する")
                alert.addButton(withTitle: "キャンセル")
                if alert.runModal() != .alertFirstButtonReturn {
                    NSApp.reply(toApplicationShouldTerminate: false)
                    return
                }
            }
            self.shutdownServer {
                NSApp.reply(toApplicationShouldTerminate: true)
            }
        }
        return .terminateLater
    }

    func runningAppNames(_ done: @escaping ([String]) -> Void) {
        var request = URLRequest(url: Config.baseURL.appendingPathComponent("api/apps"))
        request.timeoutInterval = 3
        URLSession.shared.dataTask(with: request) { data, _, _ in
            var names: [String] = []
            if let data = data,
               let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               let apps = object["apps"] as? [[String: Any]] {
                for app in apps {
                    let runtime = app["runtime"] as? [String: Any]
                    if (runtime?["running"] as? Bool) == true, let name = app["name"] as? String {
                        names.append(name)
                    }
                }
            }
            DispatchQueue.main.async { done(names) }
        }.resume()
    }

    // kanri のサーバーと、そこから起動したアプリを止める
    func shutdownServer(_ done: @escaping () -> Void) {
        var request = URLRequest(url: Config.baseURL.appendingPathComponent("api/shutdown"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = "{}".data(using: .utf8)
        request.timeoutInterval = 3
        URLSession.shared.dataTask(with: request) { _, _, _ in
            DispatchQueue.main.async { done() }
        }.resume()
    }
}

// install-mac.sh が Info.plist に kanri の場所を書き込む
let kanriDir = (Bundle.main.object(forInfoDictionaryKey: "KanriDirectory") as? String) ?? ""
let app = NSApplication.shared
let delegate = AppDelegate(kanriDir: kanriDir)
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
