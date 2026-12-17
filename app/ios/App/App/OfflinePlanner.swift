#if SNAP_OFFLINE && !HOST_PROOF
import Capacitor
import OPDKit
import UIKit
import WebKit

@MainActor
final class OfflinePlanner: CAPBridgeViewController {
    private var session: PublicDocument?

    static func root() -> UIViewController {
        let resources = Bundle.main.bundleURL
        let native = resources.appendingPathComponent("SNAPOffline")
        do {
            let bundle = try PublicBundle(
                webRoot: resources.appendingPathComponent("public"),
                nativeRoot: native.appendingPathComponent("dist-ios-native"),
                inventorySHA256: PublicBuild.inventorySHA256,
                routes: Data(contentsOf: native.appendingPathComponent("routes.json"))
            )
            let planner = OfflinePlanner()
            let map = BundledMap(
                directory: native.appendingPathComponent("maps"),
                pins: Bundle.main.object(forInfoDictionaryKey: "SNAPMapSHA256") as? [String: String]
            )
            planner.session = PublicDocument(bundle, map: map)
            return planner
        } catch {
            let failure = UIViewController()
            failure.view.backgroundColor = .systemBackground
            var notice = UIContentUnavailableConfiguration.empty()
            notice.image = UIImage(systemName: "exclamationmark.triangle")
            notice.text = "SNAP couldn’t verify this plan."
            notice.secondaryText = "Reinstall the app to restore its offline files."
            failure.contentUnavailableConfiguration = notice
            return failure
        }
    }

    override func webViewConfiguration(for instanceConfiguration: InstanceConfiguration) -> WKWebViewConfiguration {
        let configuration = super.webViewConfiguration(for: instanceConfiguration)
        configuration.websiteDataStore = .nonPersistent()
        return configuration
    }

    override func capacitorDidLoad() {
        guard let bridge, let webView, let session,
              bridge.config.serverURL == bridge.config.localURL else {
            preconditionFailure("The planner must use its bundled server")
        }
        session.install(on: webView, origin: bridge.config.localURL)
    }
}

@MainActor
private final class PublicDocument: NSObject, WKScriptMessageHandlerWithReply, WKNavigationDelegate {
    private let bundle: PublicBundle
    private let map: BundledMap?
    private weak var view: WKWebView?
    private var origin: URL?
    private var committed: WKNavigation?
    private var generation: String?

    init(_ bundle: PublicBundle, map: BundledMap?) {
        self.bundle = bundle
        self.map = map
    }

    func install(on webView: WKWebView, origin: URL) {
        view = webView
        self.origin = origin
        let content = webView.configuration.userContentController
        content.removeAllScriptMessageHandlers()
        content.removeAllUserScripts()
        content.addScriptMessageHandler(self, contentWorld: .page, name: "planner")
        let mapMethod = map == nil ? "" : #"mapAsset: path => call("mapAsset", path),"#
        content.addUserScript(WKUserScript(source: """
            (() => {
              const ready = new Promise(accept => { window.__opdDocument = accept; });
              const call = async (...args) =>
                window.webkit.messageHandlers.planner.postMessage([await ready, ...args]);
              window.__opdIOS = Object.freeze({
                startup: () => call("startup"),
                snapshot: () => call("snapshot"),
                \(mapMethod)
                read: path => call("read", path)
              });
            })();
            """, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        webView.navigationDelegate = self
        webView.uiDelegate = nil
    }

    private func isShell(_ url: URL?) -> Bool {
        guard let url, let origin else { return false }
        let root = "\(origin.scheme ?? "")://\(origin.host ?? "")"
        return url.absoluteString == root || url.absoluteString == root + "/"
    }

    private func isMain(_ frame: WKFrameInfo) -> Bool {
        frame.isMainFrame && frame.webView === view && isShell(frame.request.url) &&
            frame.securityOrigin.protocol == origin?.scheme && frame.securityOrigin.host == origin?.host &&
            frame.securityOrigin.port == 0
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor action: WKNavigationAction,
        decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void
    ) {
        if webView === view, action.targetFrame?.isMainFrame == true,
           action.request.httpMethod == "GET", isShell(action.request.url) {
            generation = nil
            committed = nil
            decisionHandler(.allow)
            return
        }
        decisionHandler(.cancel)
        if webView === view, generation != nil, isMain(action.sourceFrame),
           action.navigationType == .linkActivated,
           let url = action.request.url, url.absoluteString == "https://privacy.expedition75.com/" {
            UIApplication.shared.open(url)
        }
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        generation = nil
        committed = navigation
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard webView === view, let committed, navigation === committed, isShell(webView.url) else { return }
        let nonce = UUID().uuidString
        generation = nonce
        webView.evaluateJavaScript("window.__opdDocument('\(nonce)'); delete window.__opdDocument;")
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        generation = nil
        committed = nil
        webView.reload()
    }

    func userContentController(
        _ controller: WKUserContentController,
        didReceive message: WKScriptMessage,
        replyHandler: @escaping @MainActor @Sendable (Any?, String?) -> Void
    ) {
        guard let view, message.webView === view, message.world == .page,
              isShell(view.url), isMain(message.frameInfo), let generation,
              let fields = message.body as? [String], fields.first == generation else {
            return replyHandler(nil, "Inactive document")
        }
        switch Array(fields.dropFirst()) {
        case ["startup"]: replyHandler(bundle.startup(), nil)
        case ["snapshot"]: replyHandler(bundle.snapshot(), nil)
        default:
            if fields.count == 3, fields[1] == "read", let text = bundle.read(path: fields[2]) {
                replyHandler(text, nil)
            } else if fields.count == 3, fields[1] == "mapAsset", let map {
                let frame = message.frameInfo
                Task { @MainActor [weak self, weak view] in
                    let result = await map.asset(path: fields[2])
                    guard let self, let view, view === self.view, self.generation == generation,
                          self.isShell(view.url), self.isMain(frame) else {
                        return replyHandler(nil, "Inactive document")
                    }
                    guard let result else { return replyHandler(nil, "Unavailable in this document") }
                    replyHandler(result, nil)
                }
            } else {
                replyHandler(nil, "Unavailable in this document")
            }
        }
    }
}
#endif
