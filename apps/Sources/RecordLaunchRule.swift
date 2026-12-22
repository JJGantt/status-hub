import Foundation

/// When a launch into recording (the Home and Lock Screen widgets, the Lock Screen / Control Center control,
/// the App Shortcut, `statushub://record`) asks the page to start, and when it has failed. Pure, so its cases
/// run on the Mac (`apps/tests/run-record-launch.sh`); `RecordLaunch` in StatusHubApp.swift steps it.
///
/// A launch ends in one of its known ways: a recording started, the app was left before one could, or a
/// failure, which is reported. The page is asked only while the app is in front, because iOS refuses the
/// microphone to an app that is not, and a launch from the Lock Screen arrives before the app is.
struct RecordLaunchRule {
    enum Step: Equatable {
        case wait            // nothing to do yet; step again shortly
        case ask             // ask the page to start its recorder, then report the answer with `answered`
        case started
        case left(String)    // not in front any more: nothing to report as broken
        case failed(String)
    }

    /// A cold launch loads the whole page, over a phone connection.
    static let pageWithin: TimeInterval = 20
    /// How long the native recorder retries a refused audio session before it gives up (NativeRec `activate`).
    static let activateWithin: TimeInterval = 6
    /// Longer than that wait, so a microphone still being refused is not called a failed launch.
    static let recordingWithin: TimeInterval = activateWithin + 4
    /// Unlocking, before the app comes to the front.
    static let frontWithin: TimeInterval = 30

    private let requested: Date
    private let startsBefore: Int
    private var front: Date?
    private var asked: Date?

    /// `starts` counts the recordings the app has started: one more than at the request is this one's.
    init(now: Date, starts: Int) { requested = now; startsBefore = starts }

    mutating func step(now: Date, active: Bool, recording: Bool, starts: Int) -> Step {
        if recording || starts > startsBefore { return .started }
        guard active else {
            if front != nil { return .left(asked == nil ? "before the page was ready" : "before the microphone opened") }
            return now.timeIntervalSince(requested) > Self.frontWithin ? .left("never came to the front") : .wait
        }
        if front == nil { front = now }
        if let asked {
            return now.timeIntervalSince(asked) > Self.recordingWithin ? .failed("the page was asked and no recording started") : .wait
        }
        return now.timeIntervalSince(front ?? now) > Self.pageWithin ? .failed("the page never became ready") : .ask
    }

    /// The page's answer to an ask. Not taken (still loading, or about to reload itself) is asked again.
    mutating func answered(taken: Bool, now: Date) { if taken { asked = now } }

    /// The page loaded again before a recording started, so whatever took the ask is gone.
    mutating func pageLoaded() { asked = nil }
}
