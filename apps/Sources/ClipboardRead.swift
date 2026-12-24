#if os(iOS)
import UIKit
import WebKit

/// The screen view's Paste button reads the clipboard through the app: `navigator.clipboard.readText()` in
/// the web view is refused on his iPhone (docs/SCREEN.md). iOS asks to allow the paste itself.
/// Only the hub's own page may ask, never a page framed in it or a published report. The text is never logged.
final class ClipboardRead: NSObject, WKScriptMessageHandlerWithReply {
    static let name = "clipboard"

    func userContentController(_ c: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        let frame = message.frameInfo
        let path = frame.request.url?.path ?? ""
        guard frame.isMainFrame, let host = URL(string: Auth.host)?.host,
              frame.securityOrigin.host == host, path.isEmpty || path == "/" else {
            replyHandler(nil, "clipboard asked for by another page")
            return
        }
        // Off the main thread: the read waits for his answer to iOS's prompt, and for another device's
        // clipboard to arrive, and the picture must keep moving meanwhile.
        DispatchQueue.global(qos: .userInitiated).async {
            let board = UIPasteboard.general
            let text = board.hasStrings ? board.string : ""   // `hasStrings` asks nothing of him
            DispatchQueue.main.async {
                if let text { replyHandler(text, nil) } else { replyHandler(nil, "clipboard not allowed") }
            }
        }
    }
}
#endif
