import Foundation

/// When the watch stops waiting for an answer to a follow-up it sent (`Sessions.settle`). Pure, so
/// `tests/await-rule/main.swift` runs it on the Mac.
enum AwaitRule {
    /// The follow-ups to let go: absent from the conversation's list (no event carries their id as `cmd`)
    /// and sent longer than `after` ago. **Judged only on a list with no seq missing.** A live frame past a
    /// gap is taken before the fetch that fills the gap (`Sessions.frame`), so for that moment the list ends
    /// at the newest seq but lacks the events in between, the follow-up's own prompt among them; on waking
    /// after minutes away that frame arrives with every wait already past `after`. The hub numbers a
    /// conversation's events with no holes, so a gap always means more is on its way.
    static func gone(waiting: Set<String>, seqs: [Int], cmds: Set<String>, sentAt: [String: Date],
                     now: Date, after: TimeInterval) -> Set<String> {
        guard zip(seqs, seqs.dropFirst()).allSatisfy({ $1 == $0 + 1 }) else { return [] }
        return waiting.filter { id in
            !cmds.contains(id) && now.timeIntervalSince(sentAt[id] ?? .distantPast) > after
        }
    }
}
