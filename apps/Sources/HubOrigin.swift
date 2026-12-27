import WebKit

/// **Only the hub's own pages reach what the app does for a page** (the recorder, the clipboard, the
/// microphone grant). WebKit offers every script message handler to every frame, and the hub shows pages a
/// session wrote, sandboxed into an opaque origin (server lib/untrusted.js), whose scripts run: without this
/// check such a page could start a recording or read the clipboard. An opaque origin has an empty host.
enum HubOrigin {
    static func isHub(_ origin: WKSecurityOrigin) -> Bool {
        guard let hub = URL(string: Auth.host), let host = hub.host else { return false }
        return origin.host == host && origin.protocol == hub.scheme
    }
}
