import Foundation
import os
import SessionCore

/// Reports a counted set to the data layer, and amends it afterwards.
///
/// The watch stays dumb: it says how many reps happened and when, and nothing about
/// what movement it was. The exercise and weight are armed separately — "set the set
/// watcher to chest presses at 80 pounds" — and a trigger attaches that meaning. If
/// nothing was armed when the set happened the report is stored and simply never
/// becomes training data, which is the right failure: losing a log entry is
/// recoverable, guessing the exercise is not.
///
/// Edits act on the REPORT, never on the training log directly, and only on a report
/// from the last two hours; the `workset` function holds that rule (see `DataLayer`).
@MainActor
enum SetReporter {

    /// Every set and edit goes through here: kept on disk until the server has it
    /// (`ReportQueue`), so a gym with no connection loses nothing.
    static let queue = ReportQueue(directory: DataLayer.directory("watchset-reports"), log: WatchsetHost.queueLog) {
        await DataLayer.send($0.route, $0.method, body: $0.body)
    }

    /// Reads that failed since the last one that worked, so a watch that stays offline
    /// reports the outage once and says when it ended.
    private nonisolated static let watcherMisses = OSAllocatedUnfairLock(initialState: 0)

    /// What the watcher is currently armed to, so the watch can say whether a set it
    /// counts is actually being logged.
    ///
    /// `reachable` is false only when the request itself failed. Without it, a watch
    /// with no route to the network is indistinguishable from a watcher that was never
    /// armed — both produce nil, both read "not logging", and the lifter has no way to
    /// tell "arm it" from "your watch is offline". Those need different reactions.
    nonisolated static func armedExercise(then: @escaping @Sendable (Armed?, _ reachable: Bool) -> Void) {
        Task {
            // The server decides armed-ness (set_watcher_is_armed: ten minutes with no set
            // disarms it) and returns nulls when nothing is armed.
            let why: String
            switch await DataLayer.send("watcher", "POST", body: nil) {
            case .done(let d):
                if let rows = try? JSONSerialization.jsonObject(with: d) as? [[String: Any]], let row = rows.first {
                    let missed = watcherMisses.withLock { n in defer { n = 0 }; return n }
                    if missed > 0 { WatchsetHost.current?.log("watcher-read-back", ["misses": "\(missed)"]) }
                    return then(armed(row), true)
                }
                why = "no row in the answer"
            case .unreachable(let w), .refused(let w, _): why = w
            }
            if watcherMisses.withLock({ n in n += 1; return n }) == 1 {
                WatchsetHost.fail("watcher-read-failed", ["error": why])
            }
            then(nil, false)
        }
    }

    private nonisolated static func armed(_ row: [String: Any]) -> Armed? {
        guard let ex = row["exercise"] as? String else { return nil }
        // Bodyweight reads as "bodyweight", not "0 lb" — matching the hub.
        let w = row["weight_lbs"] as? Double
        let label = w.map { $0 == 0 ? "\(ex) · bodyweight" : "\(ex) · \(Int($0)) lb" } ?? ex
        return Armed(label: label, exercise: ex, weight: w)
    }
}
