import Foundation

/// The order of the hub thread on the watch: where a row arriving live goes, and how a misordered
/// thread is recognised. Pure, so `tests/thread-order.swift` runs it on the Mac.
enum ThreadOrder {
    /// **Where a new row goes: by when it was written, never by when it got here.** The worker writes a
    /// command's words and its reply in one transaction, but they reach the watch separately (two message
    /// frames, the answer's own rows, a reload), in no promised order. Appended on arrival, a reply that
    /// came first put its own command under it. A row with no time (the fallback's) goes at the end, and
    /// a command's words always go above a reply to them already in the thread.
    static func place(_ row: Message, in rows: [Message]) -> Int {
        var at = rows.count
        if let t = row.created_at, let i = rows.firstIndex(where: { ($0.created_at ?? "") > t }) { at = i }
        if row.role == "user", let rid = row.request_id,
           let i = rows.firstIndex(where: { $0.role == "assistant" && $0.request_id == rid }) { at = min(at, i) }
        return at
    }

    /// **Rows put in order by their own times and pairing, never by where they sit in another list.**
    /// Home's held rows outlive the thread they came from (`threadCap` trims its oldest rows, a reload
    /// replaces it), so ordering them by position there sent every trimmed row to the end: a trim that
    /// fell between a command's words and its reply drew the reply above them.
    static func sorted(_ rows: [Message]) -> [Message] {
        var out: [Message] = []
        for r in rows { out.insert(r, at: place(r, in: out)) }
        return out
    }

    /// Every command whose reply is drawn above its words: the request id, and where each one is.
    /// A row id seen twice counts at its first place only.
    static func misordered(_ rows: [Message]) -> [(id: String, replyAt: Int, wordsAt: Int)] {
        var replyAt: [String: Int] = [:]
        var seen: Set<String> = []
        var out: [(id: String, replyAt: Int, wordsAt: Int)] = []
        for (i, m) in rows.enumerated() {
            guard seen.insert(m.id).inserted, let rid = m.request_id else { continue }
            if m.role == "assistant" { if replyAt[rid] == nil { replyAt[rid] = i }; continue }
            if m.role == "user", let r = replyAt[rid] { out.append((rid, r, i)) }
        }
        return out
    }
}
