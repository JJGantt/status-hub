import Foundation
import CoreMotion
import os
import RepCounter

/// Records one contiguous set of device motion.
///
/// Reference frame is `.xMagneticNorthZVertical`: Z is locked to vertical by gravity
/// and X to magnetic north by the magnetometer, so yaw is an absolute heading rather
/// than drifting from wherever the watch happened to start.
@MainActor
final class CaptureManager: ObservableObject {
    @Published private(set) var isRecording = false
    @Published private(set) var sampleCount = 0
    @Published private(set) var elapsed: TimeInterval = 0
    @Published private(set) var quality: CaptureQuality?
    @Published private(set) var lastFailure: String?

    /// Longest recording, and what to do when it is reached. Nil for the counter, which drains its
    /// samples as it goes.
    var limit: (seconds: TimeInterval, reached: @MainActor () -> Void)?

    /// Whether the running time and sample count are on screen. Off for the counter, whose screen would
    /// otherwise redraw twice a second for a whole workout to show neither.
    private let showsProgress: Bool
    private let activity = ActivityMonitor()

    private let motion = CMMotionManager()
    private let queue = OperationQueue()
    /// Written by the motion queue and drained by the session, so it is behind a lock
    /// rather than on the main actor.
    private let samples = OSAllocatedUnfairLock(initialState: [MotionSample]())
    private var ticker: Timer?
    private var startedAt: Date?

    /// 100 Hz, the rate the reference recordings were made at.
    private let interval = 0.01

    init(showsProgress: Bool) {
        self.showsProgress = showsProgress
        queue.name = "com.jaredgantt.workset.motion"
        queue.maxConcurrentOperationCount = 1
    }

    /// Recording from the press. The workout session follows: it matters once the wrist drops, takes a
    /// moment to start, and `KeepAlive` shows whether it is on.
    func start() {
        guard !isRecording else { return }
        guard motion.isDeviceMotionAvailable else {
            lastFailure = "device motion unavailable"
            WatchsetHost.fail("motion-unavailable")
            return
        }
        samples.withLock { $0.removeAll() }
        sampleCount = 0
        quality = nil
        lastFailure = nil
        elapsed = 0
        startedAt = Date()

        activity.start()
        motion.deviceMotionUpdateInterval = interval
        motion.startDeviceMotionUpdates(using: .xMagneticNorthZVertical, to: queue,
                                        withHandler: Self.recorder(into: samples, activity: activity.latest))

        isRecording = true
        // The app holds the workout session (one app can hold one at a time). Say WHY it
        // could not, rather than nothing: without it the recording stops on wrist-down.
        Task {
            let failure = await KeepAlive.shared.hold.acquire(self)
            if isRecording { lastFailure = failure }
        }
        guard showsProgress else { return }
        ticker = Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.tick() }
        }
    }

    /// The device-motion handler. Built outside the main actor because CoreMotion calls
    /// it on the motion queue; a closure formed inside a main-actor method would be
    /// isolated to the main actor and trap when called from there.
    ///
    /// Built anew for each run, so CoreMotion's error is reported once a run however often it repeats.
    private nonisolated static func recorder(
        into samples: OSAllocatedUnfairLock<[MotionSample]>,
        activity: OSAllocatedUnfairLock<ActivityMonitor.Reading>
    ) -> CMDeviceMotionHandler {
        let failed = OSAllocatedUnfairLock(initialState: false)
        return { data, error in
            if let error, failed.withLock({ let first = !$0; $0 = true; return first }) {
                WatchsetHost.fail("motion-failed", ["error": String(String(describing: error).prefix(120))])
            }
            guard let d = data else { return }
            let act = activity.withLock { $0 }
            let s = MotionSample(
                sensorTime: d.timestamp,
                userAccel: SIMD3(d.userAcceleration.x, d.userAcceleration.y, d.userAcceleration.z),
                rotationRate: SIMD3(d.rotationRate.x, d.rotationRate.y, d.rotationRate.z),
                gravity: SIMD3(d.gravity.x, d.gravity.y, d.gravity.z),
                attitude: SIMD3(d.attitude.pitch, d.attitude.roll, d.attitude.yaw),
                magAccuracy: Int(d.magneticField.accuracy.rawValue),
                activityMask: act.mask,
                activityConfidence: act.confidence)
            samples.withLock { $0.append(s) }
        }
    }

    func stop() -> [MotionSample] {
        guard isRecording else { return [] }
        motion.stopDeviceMotionUpdates()
        activity.stop()
        ticker?.invalidate(); ticker = nil
        KeepAlive.shared.hold.release(self)
        isRecording = false

        let out = drain()
        quality = CaptureQuality.measure(out)
        sampleCount = out.count
        return out
    }

    /// Put the last recording's summary away.
    func clear() {
        guard !isRecording else { return }
        quality = nil
        lastFailure = nil
    }

    /// Remove and return everything accumulated since the last call.
    ///
    /// Always-on counting runs for a whole workout, so nothing can accumulate here
    /// indefinitely — an hour at 100 Hz is 360,000 samples. The session keeps only
    /// the window it needs and drops the rest, so retention is its decision rather
    /// than a side effect of recording.
    nonisolated func drain() -> [MotionSample] {
        samples.withLock {
            let out = $0
            $0.removeAll(keepingCapacity: true)
            return out
        }
    }

    private func tick() {
        let n = samples.withLock { $0.count }
        sampleCount = n
        if let s = startedAt { elapsed = Date().timeIntervalSince(s) }
        if isRecording, let limit, elapsed >= limit.seconds { limit.reached() }
    }
}
