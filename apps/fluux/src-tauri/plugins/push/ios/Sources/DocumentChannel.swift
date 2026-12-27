import Foundation
import WebKit

/// Receives each page's identity at load, in page-lifecycle order, and answers once it is recorded. Registration
/// is accepted only from the main frame of the app's own web view and origin (`DocumentOrigin`).
final class DocumentChannel: NSObject, WKScriptMessageHandlerWithReply {
    static let name = "fluuxDocument"
    private let active: ActiveDocument
    private weak var owner: WKWebView?

    init(_ active: ActiveDocument, owner: WKWebView) {
        self.active = active
        self.owner = owner
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        let origin = message.frameInfo.securityOrigin
        guard message.webView === owner,
              DocumentOrigin.trusts(isMainFrame: message.frameInfo.isMainFrame, scheme: origin.protocol, host: origin.host),
              let document = message.body as? String, !document.isEmpty else {
            replyHandler(nil, "Untrusted document")
            return
        }
        active.register(document)
        replyHandler(true, nil)
    }
}
