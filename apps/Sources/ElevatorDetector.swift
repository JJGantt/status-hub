import Foundation

/// Recognises the elevator ride up to the apartment from the barometer and the step counter, and says
/// when to unlock. Pure logic, fed by `ElevatorUnlock`; tested by `apps/tests/main.swift`. Every number is
/// a `Thresholds` value the hub can override (docs/DOOR.md).
///
/// The shape of the ride is WALK, RISE, WALK: he walks into the building to the elevator, rises at least
/// `minRise` metres standing still, and walks out. A car never looks like that (nothing walks up to it
/// and then rises), so the walk before is what tells the elevator from driving up a hill.
///
/// 1. A CLIMB is the altitude rising without a flat stretch: going back from now, it starts where the
///    altitude last rose less than `flatRise` over `flatFor` seconds (the wait at the elevator). When the
///    climb reaches `minRise` within `rideWindow` seconds, the detector says `.rise` and waits.
/// 2. `ElevatorUnlock` asks iOS for the EXACT step counts (`CMPedometer.queryPedometerData`, which knows
///    when each step happened, unlike the live feed, which arrives in late batches): during the climb,
///    and in the `beforeWindow` seconds before it. `checked` decides: at most `maxRideSteps` during and at
///    least `minStepsBefore` before is a ride. Anything else is recorded and dropped.
/// 3. Then `exitSteps` steps (live feed) within `exitWithin` seconds of the last rise: unlock. A stop at
///    another floor changes nothing: he is not walking, and the rise carries on afterwards.
struct ElevatorDetector {
    /// Defaults; the hub's `app_settings.elevator_thresholds` overrides any of them at runtime
    /// (`GET /api/door/modes`, `ElevatorUnlock.refreshModes`), so tuning never needs an app build.
    struct Thresholds: Codable {
        var minRise = 5.0
        var rideWindow: TimeInterval = 120
        var maxRideSteps = 10
        var minStepsBefore = 10
        var beforeWindow: TimeInterval = 120
        var flatRise = 0.5
        var flatFor: TimeInterval = 10
        var exitSteps = 5
        var exitWithin: TimeInterval = 90

        init() {}
        // Any key the hub leaves out keeps its default (and keys it sends that no longer exist are ignored).
        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            let d = Thresholds()
            minRise = try c.decodeIfPresent(Double.self, forKey: .minRise) ?? d.minRise
            rideWindow = try c.decodeIfPresent(TimeInterval.self, forKey: .rideWindow) ?? d.rideWindow
            maxRideSteps = try c.decodeIfPresent(Int.self, forKey: .maxRideSteps) ?? d.maxRideSteps
            minStepsBefore = try c.decodeIfPresent(Int.self, forKey: .minStepsBefore) ?? d.minStepsBefore
            beforeWindow = try c.decodeIfPresent(TimeInterval.self, forKey: .beforeWindow) ?? d.beforeWindow
            flatRise = try c.decodeIfPresent(Double.self, forKey: .flatRise) ?? d.flatRise
            flatFor = try c.decodeIfPresent(TimeInterval.self, forKey: .flatFor) ?? d.flatFor
            exitSteps = try c.decodeIfPresent(Int.self, forKey: .exitSteps) ?? d.exitSteps
            exitWithin = try c.decodeIfPresent(TimeInterval.self, forKey: .exitWithin) ?? d.exitWithin
        }
    }

    enum Event: Equatable {
        case none
        /// A climb of `minRise` from `start` (seconds, the detector's clock) to `at`. The caller answers with
        /// `checked`, giving the exact steps during `start...at` and in the `beforeWindow` before `start`.
        case rise(start: TimeInterval, at: TimeInterval)
        /// The climb was not a ride: too many steps during it, or too few before it.
        case notRide(rise: Double, stepsDuring: Int, stepsBefore: Int)
        case unlock(rise: Double, rideSeconds: Double, stepsDuring: Int, stepsBefore: Int, stepsAfter: Int)
        case noExit(rise: Double, rideSeconds: Double, stepsDuring: Int, stepsBefore: Int)
        /// A ride down (a fall of `minRise` within `rideWindow`). Only recorded, for tuning.
        case down(drop: Double)
    }

    private enum State {
        case idle
        case checking(start: TimeInterval, base: Double)
        /// `from` is the live step count when the ride was confirmed; `lastRise` the last time it rose.
        case riding(start: TimeInterval, base: Double, top: Double, lastRise: TimeInterval, from: Int, during: Int, before: Int)
        case falling(top: Double)
    }

    var t: Thresholds
    private(set) var alt: [(t: TimeInterval, m: Double)] = []
    private(set) var steps: [(t: TimeInterval, n: Int)] = []
    private var state = State.idle
    /// A climb that was judged (a ride or not) is not found again in the samples it was made of.
    private var since = -TimeInterval.infinity

    init(_ t: Thresholds = Thresholds()) { self.t = t }

    /// Where the rules stand, for the debug pane (`ElevatorUnlock.publish`). Read-only.
    func status(now: TimeInterval) -> [String: Any] {
        let cur = alt.last?.m
        switch state {
        case .idle:
            return ["phase": "idle"]
        case let .checking(start, base):
            return ["phase": "checking", "base": base, "rise": (cur ?? base) - base, "since": now - start]
        case let .riding(start, base, top, lastRise, from, during, before):
            return ["phase": "riding", "base": base, "rise": top - base, "ride_s": lastRise - start,
                    "steps_during": during, "steps_before": before, "steps_after": steps(at: now) - from,
                    "steps_needed": t.exitSteps, "left_s": max(0, t.exitWithin - (now - lastRise))]
        case let .falling(top):
            return ["phase": "falling", "top": top, "drop": top - (cur ?? top)]
        }
    }

    /// Cumulative steps counted by time `at` (the last live report at or before it).
    func steps(at time: TimeInterval) -> Int { steps.last(where: { $0.t <= time })?.n ?? 0 }

    /// Samples older than this are dropped: the detector runs for as long as he is near home.
    static let keep: TimeInterval = 15 * 60

    /// Where the climb ending now began: going back from the newest sample, the first point at which the
    /// altitude had risen less than `flatRise` over the `flatFor` seconds before it. Nil if there is no
    /// flat stretch inside `recent` (the climb began before the window).
    func climbStart(_ recent: [(t: TimeInterval, m: Double)]) -> Int? {
        var i = recent.count - 1
        while i > 0 {
            let p = recent[i]
            guard let j = recent.lastIndex(where: { $0.t <= p.t - t.flatFor }) else { return nil }
            if p.m - recent[j].m < t.flatRise { return i }
            i -= 1
        }
        return nil
    }

    mutating func altitude(_ m: Double, at time: TimeInterval) -> Event {
        alt.append((time, m))
        if let first = alt.first, first.t < time - Self.keep - 60 { alt.removeAll { $0.t < time - Self.keep } }
        if let first = steps.first, first.t < time - Self.keep - 60 {
            // Keep the last count before the cut, so step differences across it stay right.
            let cut = time - Self.keep
            let last = steps.last(where: { $0.t < cut })
            steps.removeAll { $0.t < cut }
            if let last { steps.insert(last, at: 0) }
        }
        switch state {
        case .idle:
            let recent = alt.filter { $0.t >= max(time - t.rideWindow, since) }
            if let high = recent.max(by: { $0.m < $1.m }), high.m - m >= t.minRise {
                state = .falling(top: high.m)
                return .none
            }
            guard let s = climbStart(recent) else { return .none }
            let climb = recent[s...]
            guard let low = climb.min(by: { $0.m < $1.m }), m - low.m >= t.minRise else { return .none }
            state = .checking(start: recent[s].t, base: low.m)
            return .rise(start: recent[s].t, at: time)
        case let .checking(start, _):
            // The step query never answered: give up on this climb rather than wait forever.
            if time - start > t.rideWindow + 60 { state = .idle; since = time }
            return .none
        case let .riding(start, base, top, lastRise, from, during, before):
            if m > top { state = .riding(start: start, base: base, top: m, lastRise: time, from: from, during: during, before: before) }
            else if time - lastRise > t.exitWithin {
                state = .idle; since = time
                return .noExit(rise: top - base, rideSeconds: lastRise - start, stepsDuring: during, stepsBefore: before)
            }
        case let .falling(top):
            // Recorded once the car has stopped going down, with the whole drop.
            guard let past = alt.last(where: { $0.t <= time - t.flatFor }), past.m - m < t.flatRise else { return .none }
            state = .idle; since = time
            return .down(drop: top - m)
        }
        return .none
    }

    /// The exact steps for the climb `rise` reported: `during` it, and `before` it. `time` is now.
    mutating func checked(during: Int, before: Int, at time: TimeInterval) -> Event {
        guard case let .checking(start, base) = state else { return .none }
        let top = alt.last?.m ?? base
        guard during <= t.maxRideSteps, before >= t.minStepsBefore else {
            state = .idle; since = time
            return .notRide(rise: top - base, stepsDuring: during, stepsBefore: before)
        }
        state = .riding(start: start, base: base, top: top, lastRise: time, from: steps(at: time), during: during, before: before)
        return .none
    }

    mutating func stepCount(_ n: Int, at time: TimeInterval) -> Event {
        steps.append((time, n))
        guard case let .riding(start, base, top, lastRise, from, during, before) = state else { return .none }
        guard n - from >= t.exitSteps else { return .none }
        state = .idle; since = time
        return .unlock(rise: top - base, rideSeconds: lastRise - start, stepsDuring: during, stepsBefore: before, stepsAfter: n - from)
    }
}
