import Foundation

/// The log line for a request of the handoff screen that failed. Pure, so `tests/handoff-miss/main.swift`
/// runs it on the Mac.
enum HandoffMiss {
    /// `away`: the watch had put the app away while the request was out (`Hub.backgrounded`). The transport
    /// counted it (`Hub.requestFailed`), so this line is stored without being raised beside it. In front it is
    /// an error. `waited` is how long the request was out, which places the press against the steps before it.
    static func line(_ what: String, _ error: Error, away: Bool, waited: TimeInterval) -> [String: Any] {
        var fields: [String: Any] = ["msg": "handoff \(what): \(String(describing: error).prefix(160))",
                                     "error": error, "waited_ms": Int(waited * 1000)]
        if away {
            fields["also"] = "request-failed"
            fields["background"] = true
        }
        return fields
    }
}
