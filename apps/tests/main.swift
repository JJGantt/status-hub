// The elevator ride rules (Sources/ElevatorDetector.swift). Run: apps/tests/run-elevator-detector.sh
import Foundation
var failures = 0
func check(_ ok: Bool, _ what: String) { if !ok { failures += 1; print("FAIL:", what) } else { print("ok:", what) } }

/// Feeds a scripted trace: altitude every second from `alt(t)`, live steps from `steps(t)` every 2 s,
/// delivered `lag` seconds late (the live feed's real behaviour), and answers each `.rise` with the exact
/// step counts the step history would give.
func run(_ seconds: Int, alt: (Double) -> Double, steps: (Double) -> Int, lag: Double = 0,
         _ th: ElevatorDetector.Thresholds = ElevatorDetector.Thresholds()) -> [ElevatorDetector.Event] {
    var d = ElevatorDetector(th)
    var out: [ElevatorDetector.Event] = []
    func take(_ e: ElevatorDetector.Event, _ t: Double) {
        guard e != .none else { return }
        if case let .rise(start, at) = e {
            let during = steps(at) - steps(start), before = steps(start) - steps(max(0, start - th.beforeWindow))
            take(d.checked(during: during, before: before, at: t), t)
            return
        }
        out.append(e)
    }
    for i in 0...seconds {
        let t = Double(i)
        take(d.altitude(alt(t), at: t), t)
        if i % 2 == 0 { take(d.stepCount(steps(max(0, t - lag)), at: t), t) }
    }
    return out
}
func unlocks(_ e: [ElevatorDetector.Event]) -> Int { e.filter { if case .unlock = $0 { return true }; return false }.count }
func notRides(_ e: [ElevatorDetector.Event]) -> Int { e.filter { if case .notRide = $0 { return true }; return false }.count }

// The usual trip: walks 30 steps to the elevator over 30 s, waits 15 s, rides up 10 m over 20 s standing
// still, then walks out from 70 s.
let rise = { (t: Double) in t < 45 ? 0 : t < 65 ? (t - 45) * 0.5 : 10 }
let walkInOut = { (t: Double) in t < 30 ? Int(t) : t < 70 ? 30 : 30 + Int(t - 70) }

let ride = run(120, alt: rise, steps: walkInOut)
check(unlocks(ride) == 1 && ride.count == 1, "walk, ride up, walk out: unlocks once")
if case let .unlock(r, _, during, before, after)? = ride.first { check(r >= 9.5 && during == 0 && before >= 10 && after >= 5, "the unlock carries the rise and the steps") }
check(unlocks(run(120, alt: rise, steps: walkInOut, lag: 8)) == 1, "the live feed's 8 s lag does not stop it")
check(unlocks(run(120, alt: rise, steps: { t in min(Int(t), 30) })) == 0, "a ride with no steps after it does not unlock")
check(run(200, alt: rise, steps: { t in min(Int(t), 30) }).contains { if case .noExit = $0 { return true }; return false },
      "a ride with no steps after it gives up as noExit")
// Driving up a hill near home: nothing walked before the rise.
let car = run(120, alt: rise, steps: { t in t < 70 ? 0 : Int(t - 70) })
check(unlocks(car) == 0 && notRides(car) == 1, "a rise with no walking before it (a car) is not a ride")
check(unlocks(run(120, alt: rise, steps: { t in Int(t * 1.8) })) == 0, "walking all through the rise is not a ride")
let down = run(120, alt: { t in t < 45 ? 0 : t < 65 ? -(t - 45) * 0.5 : -10 }, steps: walkInOut)
check(down.count == 1 && { if case .down = down[0] { return true }; return false }(), "a ride down is recorded once and never unlocks")
check(run(120, alt: { t in t < 45 ? 0 : t < 49 ? (t - 45) * 0.5 : 2 }, steps: walkInOut).isEmpty, "a 2 m rise is nothing")
check(run(120, alt: { _ in 0 }, steps: { t in Int(t) }).isEmpty, "walking on the flat does nothing")
// The car stops at floor 2 for 8 s, then carries on; nobody steps out at floor 2.
let stop = { (t: Double) in t < 45 ? 0 : t < 53 ? (t - 45) * 0.5 : t < 61 ? 4 : t < 73 ? 4 + (t - 61) * 0.5 : 10 }
let stopRide = run(140, alt: stop, steps: { t in t < 30 ? Int(t) : t < 80 ? 30 : 30 + Int(t - 80) })
check(unlocks(stopRide) == 1, "a stop at another floor then the rest of the ride unlocks once")
// Arriving by car (2026-11-29): the drive in drops 8.7 m, he walks 40 steps to the lobby while the height
// drifts up 2.5 m, waits, rides up 11.8 m with no steps, and walks out.
let arrive = { (t: Double) -> Double in
    t < 20 ? 0 : t < 40 ? -(t - 20) * 0.435 : t < 130 ? -8.7 + (t - 40) * 0.028 : t < 150 ? -6.2 : t < 163 ? -6.2 + (t - 150) * 0.9 : 5.5 }
let arriveSteps = { (t: Double) -> Int in t < 45 ? 0 : t < 125 ? Int((t - 45) / 2) : t < 170 ? 40 : 40 + Int(t - 170) }
check(unlocks(run(220, alt: arrive, steps: arriveSteps, lag: 8)) == 1, "driving in, walking to the elevator and riding up unlocks once")

// Hours near home: the buffers stay bounded and a ride after them still unlocks.
var long = ElevatorDetector()
var got: [ElevatorDetector.Event] = []
for i in 0...(4 * 3600) { let t = Double(i); _ = long.altitude(0, at: t); if i % 2 == 0 { _ = long.stepCount(i / 100, at: t) } }
let base = 4 * 36
for i in 0...120 {
    let t = Double(4 * 3600 + 1 + i)
    var e = long.altitude(rise(Double(i)), at: t)
    if case let .rise(start, at) = e {
        let rel = { (x: Double) in base + walkInOut(x - Double(4 * 3600 + 1)) }
        e = long.checked(during: rel(at) - rel(start), before: rel(start) - rel(start - 120), at: t)
    }
    if e != .none { got.append(e) }
    if i % 2 == 0 { let s = long.stepCount(base + walkInOut(Double(i)), at: t); if s != .none { got.append(s) } }
}
check(long.alt.count < 1100, "four hours near home keep at most about fifteen minutes of samples")
check(unlocks(got) == 1, "a ride after hours near home still unlocks")

// The near-home trace's location accuracy (Sources/TracePolicy.swift).
typealias TP = TracePolicy
check(TP.mode(current: .low, activity: .walking, stationarySince: nil, now: 0) == .best, "walking switches to best accuracy at once")
check(TP.mode(current: .low, activity: .automotive, stationarySince: nil, now: 0) == .best, "driving switches to best accuracy at once")
check(TP.mode(current: .best, activity: .stationary, stationarySince: 100, now: 150) == .best, "a short stop keeps best accuracy")
check(TP.mode(current: .best, activity: .stationary, stationarySince: 100, now: 220) == .low, "two minutes stationary drops to low accuracy")
check(TP.mode(current: .low, activity: .stationary, stationarySince: 0, now: 10) == .low, "stationary at low stays low")
check(TP.mode(current: .best, activity: .unknown, stationarySince: nil, now: 0) == .best, "an unknown activity keeps the current mode")
check(TP.mode(current: .low, activity: .unknown, stationarySince: nil, now: 0) == .low, "an unknown activity keeps low too")

print(failures == 0 ? "all passed" : "\(failures) failed")
if failures > 0 { exit(1) }
