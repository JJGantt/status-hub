import Foundation

/// The answers read on this watch whose mark the hub has not confirmed (`Chat.sendRead`). The watch shows
/// them read at once, so a mark lost on the way is seen only as an answer still unread on the phone and the
/// wall. Pure, so `tests/owed-reads/main.swift` runs it on the Mac.
struct OwedReads {
    private(set) var ids: Set<String> = []

    /// A mark did not go through: it is owed, and sent when the app next comes to the front. True to send it
    /// now instead: a request suspended with the app fails just after the app is back in front
    /// (`Hub.backgrounded`), when that moment's resend may already have gone.
    mutating func failed(_ id: String, backgrounded: Bool, inFront: Bool) -> Bool {
        if backgrounded && inFront { return true }
        ids.insert(id)
        return false
    }

    /// Everything owed, to be sent again; each comes back through `failed` if it fails again.
    mutating func take() -> Set<String> {
        defer { ids = [] }
        return ids
    }
}
