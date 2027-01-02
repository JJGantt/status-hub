import Foundation

/// Why the watch refused to open its app for a workout (`Sources/WatchWorkout.swift`).
enum WatchLaunch {
    /// The watch is locked: on its charger or off the wrist. The system's "Unable to open URLs while locked
    /// or passcode compliance is pending".
    static func locked(_ error: Error) -> Bool {
        let e = error as NSError
        return e.domain == "FBSOpenApplicationErrorDomain" && e.code == 7
    }
}
