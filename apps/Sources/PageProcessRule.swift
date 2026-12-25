import Foundation

/// What to do when WebKit's process for the hub page ends under the app (iOS takes it for memory while the app
/// is behind others, or it crashes). Pure, so its cases run on the Mac (`apps/tests/run-page-process.sh`);
/// `webViewWebContentProcessDidTerminate` in StatusHubApp.swift acts on it.
///
/// A native recording outlives the page, and the page that loads next drops it (`reset`, NativeRec.swift). So a
/// page lost in the background is loaded again when the app comes back, never behind a recording still running.
struct PageProcessRule {
    enum Step: Equatable {
        case reload          // in front: a blank screen until it loads again
        case whenActive      // behind another app: load it when he comes back
        case giveUp          // it keeps dying in front: stop until the app next comes to the front
    }

    /// Deaths in front within `span` before reloading is only repeating the crash.
    static let most = 3
    static let span: TimeInterval = 60
    private var deaths: [Date] = []

    mutating func ended(now: Date, active: Bool) -> Step {
        guard active else { return .whenActive }
        deaths = deaths.filter { now.timeIntervalSince($0) < Self.span } + [now]
        return deaths.count > Self.most ? .giveUp : .reload
    }
}
