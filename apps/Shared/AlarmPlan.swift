import Foundation

/// What the phone does to the alarms it holds so that they match the hub's. Pure, with its cases in
/// tests/alarm-rule: the hub's list is `want`, the system's is `have`.
enum AlarmPlan {
    struct Want: Equatable { let key: String; let id: UUID; let at: Date }
    enum Held { case waiting, ringing }

    struct Steps: Equatable {
        var cancel: [UUID] = []     // waiting, and no longer wanted
        var stop: [UUID] = []       // ringing, and answered somewhere else
        var schedule: [String] = [] // wanted, still ahead, and not held; soonest first
    }

    /// `standDown` is Guided Access: iOS shows nothing of an alarm there and it takes the page's sound, so the
    /// phone holds none and the page, which is in front by definition, rings instead.
    /// `kept` is a snooze the hub never heard, which the phone rings by itself.
    static func steps(want: [Want], have: [UUID: Held], kept: Set<UUID> = [], now: Date, standDown: Bool) -> Steps {
        let wanted = standDown ? [] : want
        let ids = Set(wanted.map(\.id))
        var s = Steps()
        for (id, state) in have.sorted(by: { $0.key.uuidString < $1.key.uuidString }) where !ids.contains(id) && !kept.contains(id) {
            if state == .ringing { s.stop.append(id) } else { s.cancel.append(id) }
        }
        s.schedule = wanted.filter { have[$0.id] == nil && $0.at > now }.sorted { $0.at < $1.at }.map(\.key)
        return s
    }
}
