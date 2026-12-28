import Foundation

/// When a recording paused by an interruption takes the microphone back by itself. Pure, so its cases run on
/// the Mac (`apps/tests/run-retake-rule.sh`); `NativeRec` steps it every `every` seconds while paused.
///
/// iOS does not always say an interruption is over (no `ended` notification comes), so waiting for it alone
/// leaves the recording paused for good. Only with the app in front, where iOS allows it, and never during a
/// call, whose audio it would be competing with.
struct RetakeRule {
    enum Step: Equatable { case wait, take, stop }

    static let every: TimeInterval = 1
    /// Past this the recording is resumed only by the interruption's own end or by the app coming to the front.
    static let within: TimeInterval = 60
    /// Per recording, so two audio clients taking the microphone from each other come to rest.
    static let most = 3

    /// Times this recording has taken the microphone back.
    private(set) var taken = 0
    /// Tries since the current pause began, and the last refusal.
    private(set) var tries = 0
    private(set) var refusal: String?

    mutating func paused() { tries = 0; refusal = nil }

    func step(pausedFor: TimeInterval, active: Bool, calls: Int) -> Step {
        if taken >= Self.most || pausedFor > Self.within { return .stop }
        return active && calls == 0 ? .take : .wait
    }

    mutating func refused(_ why: String) { tries += 1; refusal = why }
    mutating func took() { tries += 1; taken += 1 }
}
