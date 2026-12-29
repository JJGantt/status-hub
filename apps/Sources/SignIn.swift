#if os(iOS)
import WebKit

/// Keeps the password typed on the hub's own login page, once the hub has accepted it. Everything the app
/// does outside the page (notification actions, health sync, the recorder, the token the watch is handed)
/// signs in with the Keychain's password, and the web view is seeded with it at every launch, so without
/// this a changed password leaves all of those refused and the login page back at every launch.
@MainActor
final class SignIn: NSObject, WKScriptMessageHandler {
    static let name = "hubSignIn"
    private var typed: String?

    static let script = WKUserScript(source: """
    if (location.pathname === '/login' || document.querySelector('form[action="/login"]')) {
      document.addEventListener('submit', (e) => {
        const f = e.target.elements && e.target.elements.password;
        if (f && f.value) window.webkit.messageHandlers.\(SignIn.name).postMessage(f.value);
      }, true);
    }
    """, injectionTime: .atDocumentEnd, forMainFrameOnly: true)

    func userContentController(_ c: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, HubOrigin.isHub(message.frameInfo.securityOrigin) else { return }
        typed = message.body as? String
    }

    /// The page after the form: a refused password answers at /login itself, an accepted one goes to /.
    func pageLoaded(_ url: URL?) {
        guard let pw = typed, let url, url.host == URL(string: Auth.host)?.host else { return }
        typed = nil
        guard url.path != "/login", pw != Auth.password() else { return }
        Auth.savePassword(pw)
        if Auth.password() != pw { ClientLog.fail("password-not-kept", [:]) }
    }
}
#endif
