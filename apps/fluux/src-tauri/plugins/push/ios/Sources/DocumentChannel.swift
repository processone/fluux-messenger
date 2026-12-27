import Foundation
import WebKit

/// Gives every document the owning web view loads its own identity, and records it natively as the one page
/// allowed to write names. The identity is made by a script WebKit runs at the start of each main-frame document,
/// before any page code, for the bundled app and a live-reload server alike, so a page cannot skip it and no page
/// has to register itself, and only the app's own document may report one (`AppOrigin`). WebKit delivers the messages in page-lifecycle order, which a Tauri command is not: a
/// command from a retired page can still arrive after the new page's, and `ActiveDocument` refuses it.
/// The origin of the app's own document: the bundle's `tauri://localhost` and, in a development run, exactly the
/// live-reload server the app was configured to load (Rust reads it from the effective `devUrl`, which the Tauri CLI
/// rewrites to the network address for a device). A bundled build, or a debug build with no server, trusts the bundle
/// alone, and no document seen first can claim a server. Any other main-frame document, which Tauri gives no command
/// access, must not take the mirror from the app's page.
struct AppOrigin {
    static let bundled = (scheme: "tauri", host: "localhost")
    private let development: (scheme: String, host: String, port: Int)?

    /// `developmentOrigin` is a full `scheme://host:port` URL; WebKit reports a scheme's default port as 0.
    init(developmentOrigin: String?) {
        if let text = developmentOrigin, let url = URL(string: text), let scheme = url.scheme?.lowercased(),
           scheme == "http" || scheme == "https", let host = url.host?.lowercased() {
            development = (scheme, host, url.port ?? 0)
        } else {
            development = nil
        }
    }

    func trusts(scheme: String, host: String, port: Int) -> Bool {
        if (scheme, host) == Self.bundled { return true }
        guard let development else { return false }
        return scheme.lowercased() == development.scheme && host.lowercased() == development.host && port == development.port
    }
}

final class DocumentChannel: NSObject, WKScriptMessageHandler {
    static let name = "fluuxDocument"
    /// The page reads the identity from `window.__fluuxDocument` and tags its names writes with it.
    static let source = """
    if (!window.__fluuxDocument) {
      window.__fluuxDocument = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random());
      window.webkit.messageHandlers.\(name).postMessage(window.__fluuxDocument);
    }
    """
    private let active: ActiveDocument
    private weak var owner: WKWebView?
    private let origin: AppOrigin

    init(_ active: ActiveDocument, owner: WKWebView, developmentOrigin: String?) {
        self.active = active
        self.owner = owner
        origin = AppOrigin(developmentOrigin: developmentOrigin)
    }

    /// Replaces any earlier installation, and covers a document that began loading before the plugin loaded.
    func install(on web: WKWebView) {
        let controller = web.configuration.userContentController
        controller.removeScriptMessageHandler(forName: Self.name, contentWorld: .page)
        controller.add(self, contentWorld: .page, name: Self.name)
        controller.addUserScript(WKUserScript(source: Self.source, injectionTime: .atDocumentStart, forMainFrameOnly: true, in: .page))
        web.evaluateJavaScript(Self.source, completionHandler: nil)
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        let source = message.frameInfo.securityOrigin
        guard message.webView === owner, message.frameInfo.isMainFrame,
              origin.trusts(scheme: source.protocol, host: source.host, port: source.port),
              let document = message.body as? String, !document.isEmpty else { return }
        active.register(document)
    }
}
