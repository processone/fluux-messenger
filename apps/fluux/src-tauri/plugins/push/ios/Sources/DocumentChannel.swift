import Foundation
import WebKit

/// Gives every document the owning web view loads its own identity, and records it natively as the one page
/// allowed to write names. The identity is made by a script WebKit runs at the start of each main-frame document,
/// before any page code, for the bundled app and a live-reload server alike, so a page cannot skip it and no page
/// has to register itself. WebKit delivers the messages in page-lifecycle order, which a Tauri command is not: a
/// command from a retired page can still arrive after the new page's, and `ActiveDocument` refuses it.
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

    init(_ active: ActiveDocument, owner: WKWebView) {
        self.active = active
        self.owner = owner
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
        guard message.webView === owner, message.frameInfo.isMainFrame,
              let document = message.body as? String, !document.isEmpty else { return }
        active.register(document)
    }
}
