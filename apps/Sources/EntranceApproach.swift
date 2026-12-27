import Foundation

/// Decides when he is about to reach a lobby door, from GPS fixes, so a lobby race (which takes `leadS`
/// seconds from start to the door opening) can start in time (docs/DOOR.md § Lobby approach). Pure, fed by
/// `ElevatorUnlock`; tested by `apps/tests/main.swift`.
///
/// - The distance to a door is the WALKING distance: a straight line, bent only around the blocks (the
///   building, planters: polygons he never walks through), by the shortest way past their corners.
/// - The speed is how fast that distance is shrinking, a straight-line fit over the last `window` seconds,
///   so walking along the side of the building toward a corner counts only as fast as it gets him closer.
/// - A door fires when he is walking, closing on it at a walking speed, within `maxDistance`, and the time
///   left (distance / speed) is at most `leadS`. Every door fires on its own, so walking past the north
///   door to the main one fires both. A door fires again only after he has been `rearmDistance` from it,
///   or `rearmAfter` seconds have passed.
/// - `leadS` is per door (`leads`): the main pin is at the foot of its steps, the others are at their doors.
/// - Beside the building the fixes stop short of the door. The walk is then carried on at its last speed for
///   up to `maxCoast` seconds, checked on every barometer reading, so a short lead still fires.
/// - Fixes worse than `maxAccuracy`, and fixes inside a block (he is indoors) by more than they can be wrong,
///   are ignored.
/// - THE CAR (`fromCar`): after driving here, the walk left to the main door is estimated from every fix
///   since he parked, each weighted by its accuracy, and from the steps he takes. No parking spot is assumed.
/// - THE STEPS (`altitude`): the entrance steps are a barometer climb of 1.4-1.9 m over 8-12 s, walking,
///   ending at the door, never faster than about 0.25 m/s. A climb of `stepsRise` within `stepsWindow`
///   seconds, under `stepsMaxRise` and rising no faster than `stepsMaxRate` m/s over the last 2 s (the
///   elevator rises 0.5-1 m/s, straight after a walk), while walking, with the last good fix within `stepsNear` of a door, fires that door
///   again as a `steps` trigger: a second race in case the first opened too early or not at all. It fires
///   on its own rearm, separate from the GPS one.
struct EntranceApproach {
    struct Tuning: Codable {
        var maxAccuracy = 20.0
        var window: TimeInterval = 8
        var minSpeed = 0.4
        var maxSpeed = 2.5
        var maxDistance = 80.0
        var maxCoast: TimeInterval = 12
        var maxSnap = 8.0
        var outDistance = 20.0
        var outAccuracy = 10.0
        var backBy = 8.0
        var backSteps = 6
        var backStepAge: TimeInterval = 7
        var carDoor = "main"
        var carSpeed = 4.0
        var carFixes = 3
        var carFixAccuracy = 10.0
        var carAge: TimeInterval = 1800
        var carLead: TimeInterval = 20
        var carClimb: TimeInterval = 9
        var carSteps = 6
        var carStepAge: TimeInterval = 6
        var stride = 0.75
        var cadence = 1.9
        var drift = 1.0
        var rearmDistance = 100.0
        var rearmAfter: TimeInterval = 600
        var stepsRise = 0.8
        var stepsMaxRise = 3.0
        var stepsMaxRate = 0.4
        var stepsWindow: TimeInterval = 8
        var stepsNear = 15.0
        var stepsFixAge: TimeInterval = 15

        init() {}
        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            let d = Tuning()
            maxAccuracy = try c.decodeIfPresent(Double.self, forKey: .maxAccuracy) ?? d.maxAccuracy
            window = try c.decodeIfPresent(TimeInterval.self, forKey: .window) ?? d.window
            minSpeed = try c.decodeIfPresent(Double.self, forKey: .minSpeed) ?? d.minSpeed
            maxSpeed = try c.decodeIfPresent(Double.self, forKey: .maxSpeed) ?? d.maxSpeed
            maxDistance = try c.decodeIfPresent(Double.self, forKey: .maxDistance) ?? d.maxDistance
            maxCoast = try c.decodeIfPresent(TimeInterval.self, forKey: .maxCoast) ?? d.maxCoast
            maxSnap = try c.decodeIfPresent(Double.self, forKey: .maxSnap) ?? d.maxSnap
            outDistance = try c.decodeIfPresent(Double.self, forKey: .outDistance) ?? d.outDistance
            outAccuracy = try c.decodeIfPresent(Double.self, forKey: .outAccuracy) ?? d.outAccuracy
            backBy = try c.decodeIfPresent(Double.self, forKey: .backBy) ?? d.backBy
            backSteps = try c.decodeIfPresent(Int.self, forKey: .backSteps) ?? d.backSteps
            backStepAge = try c.decodeIfPresent(TimeInterval.self, forKey: .backStepAge) ?? d.backStepAge
            carDoor = try c.decodeIfPresent(String.self, forKey: .carDoor) ?? d.carDoor
            carSpeed = try c.decodeIfPresent(Double.self, forKey: .carSpeed) ?? d.carSpeed
            carFixes = try c.decodeIfPresent(Int.self, forKey: .carFixes) ?? d.carFixes
            carFixAccuracy = try c.decodeIfPresent(Double.self, forKey: .carFixAccuracy) ?? d.carFixAccuracy
            carAge = try c.decodeIfPresent(TimeInterval.self, forKey: .carAge) ?? d.carAge
            carLead = try c.decodeIfPresent(TimeInterval.self, forKey: .carLead) ?? d.carLead
            carClimb = try c.decodeIfPresent(TimeInterval.self, forKey: .carClimb) ?? d.carClimb
            carSteps = try c.decodeIfPresent(Int.self, forKey: .carSteps) ?? d.carSteps
            carStepAge = try c.decodeIfPresent(TimeInterval.self, forKey: .carStepAge) ?? d.carStepAge
            stride = try c.decodeIfPresent(Double.self, forKey: .stride) ?? d.stride
            cadence = try c.decodeIfPresent(Double.self, forKey: .cadence) ?? d.cadence
            drift = try c.decodeIfPresent(Double.self, forKey: .drift) ?? d.drift
            rearmDistance = try c.decodeIfPresent(Double.self, forKey: .rearmDistance) ?? d.rearmDistance
            rearmAfter = try c.decodeIfPresent(TimeInterval.self, forKey: .rearmAfter) ?? d.rearmAfter
            stepsRise = try c.decodeIfPresent(Double.self, forKey: .stepsRise) ?? d.stepsRise
            stepsMaxRise = try c.decodeIfPresent(Double.self, forKey: .stepsMaxRise) ?? d.stepsMaxRise
            stepsMaxRate = try c.decodeIfPresent(Double.self, forKey: .stepsMaxRate) ?? d.stepsMaxRate
            stepsWindow = try c.decodeIfPresent(TimeInterval.self, forKey: .stepsWindow) ?? d.stepsWindow
            stepsNear = try c.decodeIfPresent(Double.self, forKey: .stepsNear) ?? d.stepsNear
            stepsFixAge = try c.decodeIfPresent(TimeInterval.self, forKey: .stepsFixAge) ?? d.stepsFixAge
        }
    }

    struct LatLng: Equatable { var lat: Double; var lng: Double }
    struct P: Equatable { var x: Double; var y: Double }

    struct Fire: Equatable {
        var door: String
        var distance: Double
        var speed: Double
        var eta: Double
        /// `gps` (the approach), `car` (the walk from where he parked) or `steps` (the climb up the entrance steps).
        var trigger = "gps"
        /// He was outside, away from every door, and has turned back on foot (`turned`).
        var returning = false
    }

    var tuning: Tuning
    /// The lead time for each door; `leadS` for one the hub gave none.
    let leadS: Double
    let leads: [String: Double]
    private let origin: LatLng
    private let doors: [String: P]
    private let blocks: [[P]]
    /// The blocks' convex corners pushed half a metre out (`bends`), the points a path may bend at.
    private let corners: [P]
    private var history: [String: [(t: TimeInterval, d: Double)]] = [:]
    /// The latest good read of the walk to each door: when it was, how far he was and how fast he closed.
    private var walks: [String: (t: TimeInterval, d: Double, v: Double)] = [:]
    /// Since he was last outside and `outDistance` from every door: the furthest he got from each, when, and
    /// the step count then. Empty until he is out, and again from each ride down (`rodeDown`).
    private var turn: [String: (t: TimeInterval, d: Double, steps: Int)] = [:]
    private var back: Set<String> = []
    private var lastStep: (t: TimeInterval, n: Int) = (-.infinity, 0)
    /// He drove here and has not been in since: when he last drove, the step count then, and the walk left to
    /// `carDoor` (m) with its variance, kept by `located` and `stepped`.
    private var car: (t: TimeInterval, steps: Int, left: Double, variance: Double, at: TimeInterval)?
    private var fast = 0
    private var fired: [String: TimeInterval] = [:]
    private var stepsFired: [String: TimeInterval] = [:]
    /// The last good fix's distance to each door, and when it was taken: where the steps are.
    private var lastDistances: (t: TimeInterval, ds: [String: Double])?
    private var alts: [(t: TimeInterval, a: Double)] = []

    init(doors: [String: LatLng], blocks: [[LatLng]], leadS: Double, leads: [String: Double] = [:], tuning: Tuning = Tuning()) {
        let all = Array(doors.values) + blocks.flatMap { $0 }
        let o = all.isEmpty ? LatLng(lat: 0, lng: 0)
            : LatLng(lat: all.map(\.lat).reduce(0, +) / Double(all.count), lng: all.map(\.lng).reduce(0, +) / Double(all.count))
        origin = o
        self.leadS = leadS
        self.leads = leads
        self.tuning = tuning
        let proj = { (p: LatLng) in Self.project(p, o) }
        self.doors = doors.mapValues(proj)
        let bl = blocks.map { $0.map(proj) }
        self.blocks = bl
        corners = bl.flatMap(Self.bends)
    }

    /// The points a shortest path can bend at round `poly`: its convex corners (a block may be notched, as
    /// with a corridor to a door, and a path never bends at an inward corner), each pushed half a metre out
    /// along the bisector of its two edges' outward normals.
    static func bends(_ poly: [P]) -> [P] {
        let n = poly.count
        guard n >= 3 else { return [] }
        var area = 0.0
        for i in 0..<n { let a = poly[i], b = poly[(i + 1) % n]; area += a.x * b.y - b.x * a.y }
        let ccw = area > 0
        var out: [P] = []
        for i in 0..<n {
            let a = poly[(i + n - 1) % n], v = poly[i], b = poly[(i + 1) % n]
            let turn = cross(a, v, b)
            guard ccw ? turn > 0 : turn < 0 else { continue }
            // Outward normal of an edge from p to q: right of the direction for a CCW polygon, left for CW.
            func normal(_ p: P, _ q: P) -> P {
                let dx = q.x - p.x, dy = q.y - p.y, l = max(hypot(dx, dy), 1e-9)
                return ccw ? P(x: dy / l, y: -dx / l) : P(x: -dy / l, y: dx / l)
            }
            let n1 = normal(a, v), n2 = normal(v, b)
            let bx = n1.x + n2.x, by = n1.y + n2.y, bl = max(hypot(bx, by), 1e-9)
            out.append(P(x: v.x + bx / bl * 0.5, y: v.y + by / bl * 0.5))
        }
        return out
    }

    static func project(_ p: LatLng, _ o: LatLng) -> P {
        P(x: (p.lng - o.lng) * cos(o.lat * .pi / 180) * 111_320, y: (p.lat - o.lat) * 110_540)
    }

    /// He rode the elevator up: he is in, whichever door he used.
    mutating func rodeUp() { car = nil }

    // MARK: Geometry

    static func inside(_ p: P, _ poly: [P]) -> Bool {
        var c = false
        var j = poly.count - 1
        for i in 0..<poly.count {
            let a = poly[i], b = poly[j]
            if (a.y > p.y) != (b.y > p.y), p.x < (b.x - a.x) * (p.y - a.y) / (b.y - a.y) + a.x { c.toggle() }
            j = i
        }
        return c
    }

    private static func cross(_ o: P, _ a: P, _ b: P) -> Double { (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x) }

    /// Whether segments ab and cd cross at a point inside both.
    static func crosses(_ a: P, _ b: P, _ c: P, _ d: P) -> Bool {
        let d1 = cross(c, d, a), d2 = cross(c, d, b), d3 = cross(a, b, c), d4 = cross(a, b, d)
        return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))
    }

    /// Whether he can walk straight from a to b: the line goes through no block, other than a block either
    /// end is inside (a door drawn just inside the building outline is still reachable).
    func clear(_ a: P, _ b: P) -> Bool {
        for poly in blocks where !Self.inside(a, poly) && !Self.inside(b, poly) {
            if Self.inside(P(x: (a.x + b.x) / 2, y: (a.y + b.y) / 2), poly) { return false }
            for i in 0..<poly.count where Self.crosses(a, b, poly[i], poly[(i + 1) % poly.count]) { return false }
        }
        return true
    }

    /// The walking distance from `from` to `to`: shortest path through the block corners (Dijkstra).
    func walking(_ from: P, _ to: P) -> Double {
        if clear(from, to) { return hypot(to.x - from.x, to.y - from.y) }
        let nodes = [from] + corners + [to]
        var dist = [Double](repeating: .infinity, count: nodes.count)
        var done = [Bool](repeating: false, count: nodes.count)
        dist[0] = 0
        for _ in nodes.indices {
            guard let u = nodes.indices.filter({ !done[$0] }).min(by: { dist[$0] < dist[$1] }), dist[u] < .infinity else { break }
            if u == nodes.count - 1 { return dist[u] }
            done[u] = true
            for v in nodes.indices where !done[v] && clear(nodes[u], nodes[v]) {
                let w = dist[u] + hypot(nodes[v].x - nodes[u].x, nodes[v].y - nodes[u].y)
                if w < dist[v] { dist[v] = w }
            }
        }
        return dist[nodes.count - 1]
    }

    /// The walking distance from a position to each door, or nil when he is indoors: inside a block, further
    /// from its edge than the fix can be wrong (`accuracy`, at most `maxSnap`). A fix that is inside by less
    /// than that is taken as the nearest point outside.
    func distances(_ at: LatLng, accuracy: Double = 0) -> [String: Double]? {
        var p = Self.project(at, origin)
        if let poly = blocks.first(where: { Self.inside(p, $0) }) {
            let e = Self.nearestEdge(p, poly), off = hypot(e.x - p.x, e.y - p.y)
            guard off > 0, off <= min(accuracy, tuning.maxSnap) else { return nil }
            p = P(x: e.x + (e.x - p.x) / off * 0.1, y: e.y + (e.y - p.y) / off * 0.1)
            if blocks.contains(where: { Self.inside(p, $0) }) { return nil }
        }
        return doors.mapValues { walking(p, $0) }
    }

    /// The point on `poly`'s outline nearest to `p`.
    static func nearestEdge(_ p: P, _ poly: [P]) -> P {
        var best = P(x: .infinity, y: .infinity), least = Double.infinity
        for i in poly.indices {
            let a = poly[i], b = poly[(i + 1) % poly.count]
            let dx = b.x - a.x, dy = b.y - a.y, l2 = max(dx * dx + dy * dy, 1e-9)
            let u = min(max(((p.x - a.x) * dx + (p.y - a.y) * dy) / l2, 0), 1)
            let q = P(x: a.x + u * dx, y: a.y + u * dy), d = hypot(q.x - p.x, q.y - p.y)
            if d < least { least = d; best = q }
        }
        return best
    }

    // MARK: Deciding

    /// The rate the distance is shrinking (m/s, positive when closing), by least squares over `pts`.
    static func closing(_ pts: [(t: TimeInterval, d: Double)]) -> Double? {
        guard pts.count >= 3, let f = pts.first, let l = pts.last, l.t - f.t >= 3 else { return nil }
        let n = Double(pts.count)
        let mt = pts.map(\.t).reduce(0, +) / n, md = pts.map(\.d).reduce(0, +) / n
        let sxx = pts.map { ($0.t - mt) * ($0.t - mt) }.reduce(0, +)
        guard sxx > 0 else { return nil }
        let sxy = pts.map { ($0.t - mt) * ($0.d - md) }.reduce(0, +)
        return -sxy / sxx
    }

    /// A fix at `t` seconds; `walking` is whether the step counter has counted steps recently. Answers
    /// the doors to open now.
    mutating func fix(_ at: LatLng, accuracy: Double, t: TimeInterval, walking: Bool, steps: Int = 0, speed: Double = -1) -> [Fire] {
        stepped(steps, t: t)
        fast = speed >= tuning.carSpeed && accuracy <= tuning.carFixAccuracy ? fast + 1 : 0
        located(at, accuracy: accuracy, t: t, steps: steps, driving: fast >= tuning.carFixes)
        return decide(at, accuracy: accuracy, t: t, walking: walking, steps: steps) + fromCar(t: t)
    }

    /// Steps counted since the last reading shorten the walk left by a stride each.
    private mutating func stepped(_ steps: Int, t: TimeInterval) {
        guard steps != lastStep.n else { return }
        if var c = car, steps > lastStep.n {
            let walked = Double(steps - lastStep.n) * tuning.stride
            c.left = max(0, c.left - walked)
            c.variance += (0.3 * walked) * (0.3 * walked)
            car = c
        }
        lastStep = (t, steps)
    }

    /// Every fix since he parked, however rough and wherever it lands, moves the walk left toward what it says,
    /// weighted by how accurate it claims to be against how sure the estimate already is (a Kalman filter in one
    /// dimension). A block never throws one out: he is in the lot outside, and the fix is wrong.
    private mutating func located(_ at: LatLng, accuracy: Double, t: TimeInterval, steps: Int, driving: Bool) {
        guard accuracy > 0, let door = doors[tuning.carDoor], driving || car != nil else { return }
        let p = Self.project(at, origin), wrong = accuracy * accuracy
        let indoors = blocks.contains { Self.inside(p, $0) }
        let d = indoors ? hypot(door.x - p.x, door.y - p.y) : walking(p, door)
        guard !driving, var c = car else { car = (t, steps, d, wrong, t); return }
        c.variance += tuning.drift * max(0, t - c.at)
        let gain = c.variance / (c.variance + wrong)
        c.left += gain * (d - c.left)
        c.variance *= 1 - gain
        c.at = t
        car = c
    }

    /// Whether he is `carLead` seconds from the top of the steps at `carDoor`: the walk left at an ordinary pace,
    /// carried on since the last steps counted, and then the climb.
    private mutating func fromCar(t: TimeInterval) -> [Fire] {
        guard let c = car, t - c.t <= tuning.carAge, lastStep.n - c.steps >= tuning.carSteps,
              t - lastStep.t <= tuning.carStepAge, fired[tuning.carDoor] == nil else { return [] }
        let pace = tuning.stride * tuning.cadence
        let left = max(0, c.left - pace * (t - lastStep.t)), eta = left / pace + tuning.carClimb
        guard eta <= tuning.carLead else { return [] }
        fired[tuning.carDoor] = t
        car = nil
        return [Fire(door: tuning.carDoor, distance: left, speed: pace, eta: eta, trigger: "car", returning: true)]
    }

    private mutating func decide(_ at: LatLng, accuracy: Double, t: TimeInterval, walking: Bool, steps: Int) -> [Fire] {
        guard accuracy >= 0, accuracy <= tuning.maxAccuracy, let ds = distances(at, accuracy: accuracy) else {
            return due(t: t, walking: walking)
        }
        // The steps use only a fix that is outdoors as it stands: one moved out of the block may be him indoors.
        if let outdoors = distances(at) {
            lastDistances = (t, outdoors)
            if accuracy <= tuning.outAccuracy { turned(outdoors, t: t, steps: steps) }
        }
        for (door, d) in ds {
            var h = (history[door] ?? []) + [(t, d)]
            h.removeAll { $0.t < t - tuning.window }
            history[door] = h
            if let f = fired[door], d > tuning.rearmDistance || t - f > tuning.rearmAfter { fired[door] = nil }
            if let v = Self.closing(h) {
                // A good read that is not an approach (walking away, driving) ends the one before it.
                let closing = v >= tuning.minSpeed && v <= tuning.maxSpeed && d <= tuning.maxDistance
                walks[door] = closing ? (t, d, v) : nil
            }
        }
        return due(t: t, walking: walking)
    }

    /// Follows a trip out on foot. Once he has been outside and `outDistance` from every door, coming `backBy`
    /// closer to one than the furthest he got, with `backSteps` counted since,
    /// is him coming back to it, while steps are still being counted (`backStepAge`: the count runs on for some
    /// seconds after he gets in the car, and then he drives past the doors): its fires say so, and one made on the way out no longer holds it.
    private mutating func turned(_ ds: [String: Double], t: TimeInterval, steps: Int) {
        if turn.isEmpty, (ds.values.min() ?? 0) < tuning.outDistance { return }
        for (door, d) in ds {
            guard let far = turn[door], d < far.d else { turn[door] = (t, d, steps); back.remove(door); continue }
            guard far.d - d >= tuning.backBy, steps - far.steps >= tuning.backSteps, !back.contains(door) else { continue }
            back.insert(door)
            if let f = fired[door], f < far.t { fired[door] = nil }
            if let f = stepsFired[door], f < far.t { stepsFired[door] = nil }
        }
    }

    /// He rode the elevator down at `t`, known only once the ride is over: what the GPS said before it, upstairs,
    /// is not a trip out. The car is kept: the barometer can read driving in as a ride down.
    mutating func rodeDown(at t: TimeInterval) {
        turn = turn.filter { $0.value.t > t }
        back = back.filter { turn[$0] != nil }
    }

    /// The doors he reaches within their lead time at `t`, carrying each walk on at its own speed since its
    /// last good fix (at most `maxCoast` ago): beside the building the fixes stop before he is at the door.
    private mutating func due(t: TimeInterval, walking: Bool) -> [Fire] {
        guard walking else { return [] }
        var out: [Fire] = []
        // Walking since he drove here: he is coming home, whichever door it is.
        let drove = car.map { lastStep.n - $0.steps >= tuning.carSteps } ?? false
        for (door, w) in walks.sorted(by: { $0.key < $1.key }) where fired[door] == nil && t - w.t <= tuning.maxCoast {
            let eta = max(0, w.d / w.v - (t - w.t))
            guard eta <= leads[door] ?? leadS else { continue }
            fired[door] = t
            out.append(Fire(door: door, distance: w.d, speed: w.v, eta: eta, returning: drove || back.contains(door) && t - lastStep.t <= tuning.backStepAge))
        }
        return out
    }

    /// A barometer reading at `t` seconds (relative altitude, m), about one a second. Answers the doors an
    /// approach has come due for since the last fix, and the door whose entrance steps he is climbing.
    mutating func altitude(_ a: Double, t: TimeInterval, walking: Bool) -> [Fire] {
        due(t: t, walking: walking) + fromCar(t: t) + steps(a, t: t, walking: walking)
    }

    private mutating func steps(_ a: Double, t: TimeInterval, walking: Bool) -> [Fire] {
        alts.append((t, a))
        alts.removeAll { $0.t < t - tuning.stepsWindow }
        for (door, f) in stepsFired where t - f > tuning.rearmAfter || (lastDistances?.ds[door] ?? 0) > tuning.rearmDistance {
            stepsFired[door] = nil
        }
        guard walking, let low = alts.map(\.a).min(), let ld = lastDistances, t - ld.t <= tuning.stepsFixAge else { return [] }
        let rise = a - low
        let recent = alts.filter { $0.t >= t - 2 }.map(\.a).min() ?? a
        guard rise >= tuning.stepsRise, rise <= tuning.stepsMaxRise, a - recent <= tuning.stepsMaxRate * 2,
              let (door, d) = ld.ds.filter({ $0.value <= tuning.stepsNear && stepsFired[$0.key] == nil }).min(by: { $0.value < $1.value })
        else { return [] }
        stepsFired[door] = t
        return [Fire(door: door, distance: d, speed: 0, eta: 0, trigger: "steps")]
    }
}
