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

// The lobby approach (Sources/EntranceApproach.swift), on the real building: its outline as a block and
// the three door pins. Walks are simulated a fix a second, in metres east (x) and north (y) of its centre.
typealias EA = EntranceApproach
let c0 = EA.LatLng(lat: 30.3261965, lng: -81.57587885)
func ll(_ x: Double, _ y: Double) -> EA.LatLng {
    EA.LatLng(lat: c0.lat + y / 110_540, lng: c0.lng + x / (cos(c0.lat * .pi / 180) * 111_320))
}
let building = [EA.LatLng(lat: 30.3263615, lng: -81.5760666), EA.LatLng(lat: 30.3263615, lng: -81.5756911),
                EA.LatLng(lat: 30.3260315, lng: -81.5756911), EA.LatLng(lat: 30.3260315, lng: -81.5760666)]
let doorPins = ["north": EA.LatLng(lat: 30.3263742, lng: -81.5758735), "main": EA.LatLng(lat: 30.3261635, lng: -81.575675),
                "south": EA.LatLng(lat: 30.3260014, lng: -81.5758628)]
let mainXY = EA.project(doorPins["main"]!, c0)
/// Walks the waypoints at `speed` m/s, a fix a second; answers each door fired with the second it fired.
func walk(_ pts: [(Double, Double)], speed: Double = 1.4, accuracy: Double = 6, walking: Bool = true,
          blocks: [[EA.LatLng]] = [building]) -> (fires: [(t: Double, f: EA.Fire)], end: Double) {
    var a = EA(doors: doorPins, blocks: blocks, leadS: 25)
    var out: [(t: Double, f: EA.Fire)] = []
    var t = 0.0
    var pos = pts[0]
    for next in pts.dropFirst() {
        let len = hypot(next.0 - pos.0, next.1 - pos.1)
        let n = max(1, Int((len / speed).rounded()))
        for i in 1...n {
            t += len / speed / Double(n)
            let p = (pos.0 + (next.0 - pos.0) * Double(i) / Double(n), pos.1 + (next.1 - pos.1) * Double(i) / Double(n))
            out += a.fix(ll(p.0, p.1), accuracy: accuracy, t: t, walking: walking).map { (t, $0) }
        }
        pos = next
    }
    return (out, t)
}
let toMain = [(mainXY.x + 80, mainXY.y - 40), (mainXY.x + 1, mainXY.y)]
let diag = walk(toMain)
check(diag.fires.map(\.f.door) == ["main"], "a diagonal walk across the lot to the main door fires main once")
if let f = diag.fires.first { check(abs(f.t + f.f.eta - diag.end) < 3 && abs(diag.end - f.t - 25) < 3, "it fires about the lead time before he gets there") }
// Parked on the south side: east along the south wall, then north round the corner to the main door.
let corner = walk([(-30, -40), (30, -40), (30, mainXY.y), (mainXY.x + 1, mainXY.y)])
let cm = corner.fires.filter { $0.f.door == "main" }
check(cm.count == 1, "round the corner to the main door fires main")
if let f = cm.first { check(abs(f.t + f.f.eta - corner.end) < 4, "the time left counts the walk round the corner") }
let past = walk([(-40, 24), (mainXY.x + 6, 24), (mainXY.x + 6, mainXY.y), (mainXY.x + 1, mainXY.y)])
check(Set(past.fires.map(\.f.door)) == ["north", "main"], "walking past the north door to the main one fires both")
check(walk([(mainXY.x + 1, mainXY.y), (mainXY.x + 80, mainXY.y - 40)]).fires.isEmpty, "walking away from the doors fires nothing")
check(walk(toMain, speed: 8).fires.isEmpty, "driving toward a door fires nothing")
check(walk(toMain, walking: false).fires.isEmpty, "no steps, no fire")
check(walk(toMain, accuracy: 40).fires.isEmpty, "fixes worse than the accuracy limit are ignored")
let ea = EA(doors: doorPins, blocks: [building], leadS: 25)
check(ea.distances(ll(0, 0)) == nil, "a fix inside the building is ignored")
if let d = ea.distances(ll(0, -40)), let n = d["north"] { check(n > 80 && n < 95, "the walk from the south lot to the north door goes round the building (\(Int(n)) m)") }
if let d = EA(doors: doorPins, blocks: [], leadS: 25).distances(ll(0, -40)), let n = d["north"] { check(n < 70, "with no blocks it is a straight line") }

// The walkway block he drew the case for: the building and its planted border out to the walkway, with a
// corridor in to each door, so it is notched (inward corners).
let walkway = [
    EA.LatLng(lat: 30.3264141, lng: -81.5761538),
    EA.LatLng(lat: 30.3264141, lng: -81.5758909),
    EA.LatLng(lat: 30.3263649, lng: -81.5758909),
    EA.LatLng(lat: 30.3263649, lng: -81.5758574),
    EA.LatLng(lat: 30.3264141, lng: -81.5758574),
    EA.LatLng(lat: 30.3264141, lng: -81.575624),
    EA.LatLng(lat: 30.326178, lng: -81.575624),
    EA.LatLng(lat: 30.326178, lng: -81.5756945),
    EA.LatLng(lat: 30.326149, lng: -81.5756945),
    EA.LatLng(lat: 30.326149, lng: -81.575624),
    EA.LatLng(lat: 30.3259742, lng: -81.575624),
    EA.LatLng(lat: 30.3259742, lng: -81.5758473),
    EA.LatLng(lat: 30.3260205, lng: -81.5758473),
    EA.LatLng(lat: 30.3260205, lng: -81.5758809),
    EA.LatLng(lat: 30.3259742, lng: -81.5758809),
    EA.LatLng(lat: 30.3259742, lng: -81.5761538)]
let wa = EA(doors: doorPins, blocks: [walkway], leadS: 25)
check(EA.bends(walkway.map { EA.project($0, c0) }).count == 10, "a notched block bends only at its ten outer corners")
if let d = wa.distances(ll(mainXY.x + 20, mainXY.y)), let m = d["main"] { check(abs(m - 20) < 0.5, "straight down the main corridor is a straight line") }
if let d = wa.distances(ll(mainXY.x + 20, mainXY.y + 20)), let m = d["main"] { check(m > 28.5, "from off to the side, the way in to the main door goes through its corridor (\(Int(m)) m)") }
let wm = walk([(mainXY.x + 80, mainXY.y - 40), (mainXY.x + 6, mainXY.y - 10), (mainXY.x + 6, mainXY.y), (mainXY.x + 1, mainXY.y)], blocks: [walkway])
check(wm.fires.map(\.f.door) == ["main"], "with the walkway block, walking in to the main door fires main")

// A lead time per door, and a walk carried on after its fixes stop. Straight in to the main door at 1.4 m/s,
// the fixes ending `blindAt` metres out (beside the building they go bad), the barometer still ticking.
func blind(_ blindAt: Double, leads: [String: Double], ticks: Int = 30, away: Bool = false) -> [(d: Double, f: EA.Fire)] {
    var a = EA(doors: ["main": doorPins["main"]!], blocks: [walkway], leadS: 0, leads: leads)
    var out: [(d: Double, f: EA.Fire)] = []
    var t = 0.0, d = 40.0
    while d > blindAt { out += a.fix(ll(mainXY.x + d, mainXY.y), accuracy: 4, t: t, walking: true).map { (d, $0) }; t += 1; d -= 1.4 }
    if away { for _ in 0..<8 { d += 1.4; out += a.fix(ll(mainXY.x + d, mainXY.y), accuracy: 4, t: t, walking: true).map { (d, $0) }; t += 1 } }
    for _ in 0..<ticks { out += a.altitude(0, t: t, walking: true).map { (d, $0) }; t += 1; d -= 1.4 }
    return out
}
let bl = blind(16, leads: ["main": 5])
check(bl.count == 1 && bl.first?.f.trigger == "gps", "a walk whose fixes stop 16 m out still fires, once")
if let b = bl.first { check(abs(b.d - 7) < 2.5, "5 s before he is there (\(b.d) m out)") }
if let b = blind(16, leads: ["main": 15]).first { check(abs(b.d - 21) < 2.5, "a longer lead for the door fires further out (\(b.d) m)") }
check(blind(38, leads: ["main": 5]).isEmpty, "with no speed read before the fixes stop, nothing fires")
check(blind(35, leads: ["main": 5]).isEmpty, "a walk carried on past its limit is dropped")
check(blind(12, leads: ["main": 3], ticks: 12, away: true).isEmpty, "turning back before the lead time ends it")
if let raw = wa.distances(ll(mainXY.x + 4, mainXY.y + 5), accuracy: 6), let m = raw["main"] { check(m < 12, "a fix just inside the block's edge counts as the edge (\(Int(m)) m)") } else { check(false, "a fix just inside the block's edge counts as the edge") }
check(wa.distances(ll(mainXY.x + 4, mainXY.y + 5), accuracy: 0) == nil, "unless the fix is too good to be that wrong")
check(wa.distances(ll(0, 0), accuracy: 20) == nil, "deep inside the building is indoors, however poor the fix")

// Out to the car and back in (2026-12-26, 3:53 PM): out of the main door to 33 m, some seconds there, back.
// `onFoot` false is getting in the car there instead and driving back past the door.
func carRun(onFoot: Bool) -> [(t: Double, f: EA.Fire)] {
    var a = EA(doors: doorPins, blocks: [walkway], leadS: 18, leads: ["main": 10])
    var out: [(t: Double, f: EA.Fire)] = []
    var t = 0.0, steps = 0
    func at(_ d: Double) { out += a.fix(ll(mainXY.x + d, mainXY.y), accuracy: 5, t: t, walking: true, steps: steps).map { (t, $0) }; t += 1 }
    for i in 0..<6 { at(8 - Double(i)) }              // closing on the pin from indoors: a fire on the way out
    for i in 0..<25 { steps += 2; at(2 + Double(i) * 1.3) }
    for _ in 0..<12 { at(33) }
    for i in 0..<20 { if onFoot { steps += 2 } else if i < 1 { steps += 7 }; at(33 - Double(i) * 1.5) }
    return out
}
let run1 = carRun(onFoot: true).filter { $0.f.door == "main" }
check(run1.count == 2, "a run to the car fires main on the way out and again on the way back (\(run1.count))")
check(run1.first?.f.returning == false && run1.last?.f.returning == true, "only the way back is marked returning")
if let b = run1.last { check(abs(b.f.eta - 10) < 2, "with main's own lead time (\(b.f.eta) s)") }
check(carRun(onFoot: false).allSatisfy { !$0.f.returning }, "driving off past the door is not coming back")

// Upstairs the GPS can read as outside; a ride down clears that, so walking out is not coming back.
func walkOut(rode: Bool) -> [EA.Fire] {
    var a = EA(doors: doorPins, blocks: [walkway], leadS: 18, leads: ["main": 10])
    var out: [EA.Fire] = []
    _ = a.fix(ll(mainXY.x + 34, mainXY.y), accuracy: 5, t: 0, walking: true, steps: 1)
    if rode { a.rodeDown(at: 1) }
    for i in 0..<12 { out += a.fix(ll(mainXY.x + 15 - Double(i), mainXY.y), accuracy: 5, t: 30 + Double(i), walking: true, steps: 10 + i * 2) }
    return out
}
check(walkOut(rode: true).contains { $0.door == "main" } && walkOut(rode: true).allSatisfy { !$0.returning }, "after a ride down, walking up to the door from inside is not coming back")
check(walkOut(rode: false).contains { $0.returning }, "without one it would read as coming back")

// The entrance steps (EntranceApproach.altitude), on real barometer readings from home_trace: a fix 4 m
// from the main pin, then a second of altitude at a time.
func climb(_ alts: [Double], fixAt: (Double, Double) = (mainXY.x + 4, mainXY.y), walking: Bool = true, fixAge: Double = 2) -> [(t: Double, f: EA.Fire)] {
    var a = EA(doors: doorPins, blocks: [walkway], leadS: 25)
    _ = a.fix(ll(fixAt.0, fixAt.1), accuracy: 5, t: 0, walking: walking)
    return alts.enumerated().flatMap { i, v in a.altitude(v, t: fixAge + Double(i), walking: walking).map { (fixAge + Double(i), $0) } }
}
// Dec 20, 11:38 pm: the climb from +16.9 s, a second apart, then standing at the door.
let dec20 = [-4.17, -4.17, -4.12, -4.05, -3.91, -3.69, -3.44, -3.18, -2.97, -2.83, -2.74, -2.67, -2.63, -2.60, -2.57, -2.57]
let s20 = climb(dec20)
check(s20.map(\.f.door) == ["main"] && s20.first?.f.trigger == "steps", "climbing the entrance steps fires main once, as steps")
if let f = s20.first { check(f.t - 2 <= 8, "it fires partway up the steps, before the door (\(f.t - 2) s in)") }
// Dec 18: a slower climb.
check(climb([-7.41, -7.31, -7.15, -6.98, -6.75, -6.53, -6.35, -6.20, -6.10, -5.95, -5.78]).count == 1, "a slower climb fires too")
// Dec 20, the elevator straight after: flat, then 0.24, 0.45, 0.65 and about 1 m a second.
let lift = [-2.74, -2.74, -2.74, -2.68, -2.44, -1.99, -1.34, -0.52, 0.48, 1.55, 2.64, 3.70, 4.78, 5.86, 6.92, 7.85, 8.56, 9.01]
check(climb(lift).isEmpty, "the elevator rising straight after a walk does not fire")
check(climb(dec20, walking: false).isEmpty, "no steps counted, no fire")
check(climb(dec20, fixAt: (mainXY.x + 40, mainXY.y)).isEmpty, "a climb 40 m from any door fires nothing")
check(climb(dec20, fixAge: 30).isEmpty, "a climb with no recent fix fires nothing")
check(climb(dec20.reversed()).isEmpty, "walking DOWN the steps (leaving) fires nothing")
check(climb(dec20 + dec20.map { $0 + 1.6 }).count == 1, "once fired, more climbing does not fire again")

// Every recorded walk (tests/recorded-walks.txt: metres from the main pin, seconds from the top of the steps, or
// from the ride down): the 15 arrivals at the main door, 11 departures and one arrival at the side door. A door
// opens about 17 s after a fire and stays open about 8, so a main arrival has to fire 14 to 25 s before the top.
struct Walk { var name: String; var fires: [(t: Double, f: EA.Fire)] }
func recorded() -> [Walk] {
    let file = URL(fileURLWithPath: FileManager.default.currentDirectoryPath).appendingPathComponent("tests/recorded-walks.txt")
    guard let text = try? String(contentsOf: file, encoding: .utf8) else { check(false, "recorded walks are readable"); return [] }
    var pins: [String: EA.LatLng] = [:], outlines: [[EA.LatLng]] = [], out: [Walk] = []
    var a: EA?, steps = 0, stepAt = -1e9
    for line in text.split(separator: "\n") {
        let p = line.split(separator: " ").map(String.init)
        switch p[0] {
        case "door": pins[p[1]] = ll(Double(p[2])!, Double(p[3])!)
        case "block": outlines.append(stride(from: 1, to: p.count, by: 2).map { ll(Double(p[$0])!, Double(p[$0 + 1])!) })
        case "arrival", "departure", "side":
            out.append(Walk(name: line.description, fires: []))
            a = EA(doors: pins, blocks: outlines, leadS: 18, leads: ["main": 10]); steps = 0; stepAt = -1e9
        default:
            let t = Double(p[0])!, walking = t - stepAt <= 20
            var fires: [EA.Fire] = []
            switch p[1] {
            case "s": let n = Int(p[2])!; if n > steps { stepAt = t }; steps = n
            case "a": fires = a!.altitude(Double(p[2])!, t: t, walking: walking)
            case "d": a!.rodeDown(at: t)
            default: fires = a!.fix(ll(Double(p[2])!, Double(p[3])!), accuracy: Double(p[4])!, t: t, walking: walking, steps: steps, speed: Double(p[5])!)
            }
            out[out.count - 1].fires += fires.map { (t, $0) }
        }
    }
    return out
}
let walks = recorded()
check(walks.count == 27, "27 recorded walks (\(walks.count))")
for w in walks {
    let home = w.fires.filter { $0.f.door == "main" && $0.f.returning }
    if w.name.hasPrefix("arrival") {
        // On arrival 13 he stood still for 8 s before the steps, so it fires early; the climb fires it again.
        let most = w.name == "arrival 13" ? 33.0 : 26.0
        let before = home.first.map { -$0.t } ?? -99
        check(before >= 13.5 && before <= most, "\(w.name): fires \(before) s before the top of the steps")
        if w.name == "arrival 13" { check(w.fires.contains { $0.f.trigger == "steps" && $0.f.door == "main" }, "\(w.name): the climb fires too") }
    } else {
        check(home.isEmpty, "\(w.name): the main door is not opened")
        if w.name.hasPrefix("side") { check(w.fires.contains { $0.f.door == "north" }, "\(w.name): the side door is") }
    }
}

// Parking anywhere: walks he has never made, from 8 directions and 4 distances, at slow, usual and long strides.
// Outdoors the fixes are 5 m; under cover they are 22 m and off by up to 20 m to one side until 15 m from the steps.
func parked(bearing: Double, distance: Double, stride: Double, covered: Bool) -> Double? {
    var a = EA(doors: ["main": ll(0, 0)], blocks: [], leadS: 18, leads: ["main": 10])
    func at(_ d: Double, _ err: Double) -> EA.LatLng { ll(d * cos(bearing) - err * sin(bearing), d * sin(bearing) + err * cos(bearing)) }
    let pace = stride * 1.9, top = 60 + distance / pace + 9
    var t = 0.0
    while t < top {
        let walked = max(0, t - 60) * pace, d = max(0, distance - walked)
        let bad = covered && t >= 8 && d > 15
        // Drives in along the same line for 8 s, sits for 52 s, walks. The step counter reports every 2.5 s.
        let from = t < 8 ? distance + (8 - t) * 8 : d
        let n = t < 60 ? 0 : Int(floor((t - 60) / 2.5) * 2.5 * 1.9)
        let f = a.fix(at(from, bad ? 20 : 0), accuracy: bad ? 22 : 5, t: t, walking: n > 0, steps: n, speed: t < 8 ? 8 : 1)
        if f.contains(where: { $0.returning && $0.door == "main" }) { return top - t }
        t += 1
    }
    return nil
}
for covered in [false, true] {
    var all: [Double] = [], misses = 0
    for b in 0..<8 { for d in [20.0, 40, 80, 150] { for s in [0.65, 0.75, 0.85] {
        if let x = parked(bearing: Double(b) * .pi / 4, distance: d, stride: s, covered: covered) { all.append(x) } else { misses += 1 }
    } } }
    check(misses == 0 && all.min() ?? 0 >= 14 && all.max() ?? 99 <= 26,
          "parked anywhere\(covered ? ", under cover" : ""): fires \(all.min() ?? -1) to \(all.max() ?? -1) s before the top (\(misses) missed)")
}

// How a failed near-home trace upload is reported (Sources/TracePolicy.swift, TraceUploadReport).
typealias TUR = TraceUploadReport
check(TUR.level(streak: 1) == .warn, "the first failed upload of a run is an occurrence")
check((2..<TUR.raiseAfter).allSatisfy { TUR.level(streak: $0) == .none }, "failures that follow are not reported again")
check(TUR.level(streak: TUR.raiseAfter) == .fail, "still failing after \(TUR.raiseAfter) cuts is raised as an error")
check(TUR.level(streak: TUR.raiseAfter + 1) == .none && TUR.level(streak: 100) == .none, "raised once per run")

print(failures == 0 ? "all passed" : "\(failures) failed")
if failures > 0 { exit(1) }
