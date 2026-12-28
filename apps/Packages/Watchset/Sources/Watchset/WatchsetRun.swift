import Foundation
import RepCounter
import SessionCore

/// The counting session and the recorder, for as long as the app runs. The screens only show them:
/// going back from one, or swiping to another page, leaves a workout being counted exactly as it was.
@MainActor
final class WatchsetRun {
    static let shared = WatchsetRun()

    let capture = CaptureManager(showsProgress: false)
    let session = SessionCounter.live()
    let recorder = SetRecorder()

    func start() {
        capture.start()
        if capture.isRecording { session.begin(pull: { [capture] in capture.drain() }) }
    }

    func stop() {
        session.stop()
        _ = capture.stop()
    }

    /// The rep watcher was set, changed or cleared.
    func watcherChanged() {
        if session.phase != .off { session.refreshArmed() }
        if recorder.showing { recorder.refreshArmed() }
    }
}

/// Records one set without counting it, and uploads it on stop.
@MainActor
final class SetRecorder: ObservableObject {
    let capture = CaptureManager(showsProgress: true)
    /// What the recording will be labelled as.
    @Published private(set) var armed: Armed?
    @Published private(set) var uploaded = false
    /// Its page is open, or was when the recording still running began.
    private(set) var showing = false

    /// Longest recording. A set is a minute or two; one left running would otherwise hold every sample
    /// it ever took in memory, and past about thirteen minutes its file is larger than the server takes.
    private static let longest: TimeInterval = 10 * 60

    init() {
        capture.limit = (Self.longest, { [weak self] in self?.stop() })
    }

    func start() {
        uploaded = false
        capture.start()
    }

    func stop() {
        let samples = capture.stop()
        CaptureUploader.upload(samples, verdict: nil, exercise: armed?.exercise, weightLbs: armed?.weight)
        uploaded = samples.count > 8
    }

    /// The page was opened: ready for the next recording, unless one is running.
    func opened() {
        showing = true
        capture.clear()
        refreshArmed()
    }

    func closed() { showing = capture.isRecording }

    func refreshArmed() {
        SetReporter.armedExercise { [weak self] a, reachable in
            Task { @MainActor in if reachable { self?.armed = a } }
        }
    }
}

/// What the app tells Watchset.
@MainActor
public enum Watchset {
    /// Send whatever is still on the watch: the app came to the front, or the hub can be reached again.
    public static func flush() {
        SetReporter.queue.flush()
        CaptureUploader.flush()
    }

    /// The app came to the front, the only place watchOS lets a workout session start: one lost while
    /// counting or recording is taken again.
    public static func cameToFront() { Task { await KeepAlive.shared.hold.retake() } }

    /// The rep watcher changed (the hub pushes it), so what the screens say is armed is read again.
    public static func watcherChanged() { WatchsetRun.shared.watcherChanged() }
}
