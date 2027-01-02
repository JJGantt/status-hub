#if os(iOS)
import HealthKit
import UIKit

/// **Launches the watch app into a workout when a set lands while this app is in front.** The watch
/// can start its workout hold (`Watch/WorkoutHold.swift`) only while it is the app on screen, or when
/// the phone launches it this way, which reaches it in the background. The page tells native a set
/// landed (`workoutSet`, from `public/cards/workouts.js`) with that set's time; each time is acted on
/// once.
///
/// HealthKit allows the launch only while this app is active, so a set logged with the phone locked
/// starts the watch's hold when the watch app next comes to the front instead. So does one logged with
/// the watch locked (on its charger, off the wrist), which refuses the launch: that is counted, and any
/// other failure is raised.
enum WatchWorkout {
    private static let store = HKHealthStore()
    private static var launchedFor: String?

    static func setLogged(at lastSetAt: String) {
        guard lastSetAt != launchedFor, HKHealthStore.isHealthDataAvailable(),
              UIApplication.shared.applicationState == .active else { return }
        launchedFor = lastSetAt
        let config = HKWorkoutConfiguration()
        config.activityType = .traditionalStrengthTraining
        config.locationType = .indoor
        store.startWatchApp(with: config) { ok, error in
            if ok { ClientLog.note("watch-workout-launch", ["set": lastSetAt]) }
            else if let error, WatchLaunch.locked(error) { ClientLog.warn("watch-workout-launch-locked", ["error": error]) }
            else { ClientLog.fail("watch-workout-launch-failed", error.map { ["error": $0] } ?? ["why": "no error given"]) }
        }
    }
}
#endif
