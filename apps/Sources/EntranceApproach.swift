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
/// - Fixes worse than `maxAccuracy`, and fixes inside a block (he is indoors), are ignored.
struct EntranceApproach {
    struct Tuning: Codable {
        var maxAccuracy = 20.0
        var window: TimeInterval = 8
        var minSpeed = 0.4
        var maxSpeed = 2.5
        var maxDistance = 80.0
        var rearmDistance = 100.0
        var rearmAfter: TimeInterval = 600

        init() {}
        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            let d = Tuning()
            maxAccuracy = try c.decodeIfPresent(Double.self, forKey: .maxAccuracy) ?? d.maxAccuracy
            window = try c.decodeIfPresent(TimeInterval.self, forKey: .window) ?? d.window
            minSpeed = try c.decodeIfPresent(Double.self, forKey: .minSpeed) ?? d.minSpeed
            maxSpeed = try c.decodeIfPresent(Double.self, forKey: .maxSpeed) ?? d.maxSpeed
            maxDistance = try c.decodeIfPresent(Double.self, forKey: .maxDistance) ?? d.maxDistance
            rearmDistance = try c.decodeIfPresent(Double.self, forKey: .rearmDistance) ?? d.rearmDistance
            rearmAfter = try c.decodeIfPresent(TimeInterval.self, forKey: .rearmAfter) ?? d.rearmAfter
        }
    }

    struct LatLng: Equatable { var lat: Double; var lng: Double }
    struct P: Equatable { var x: Double; var y: Double }

    struct Fire: Equatable {
        var door: String
        var distance: Double
        var speed: Double
        var eta: Double
    }

    var tuning: Tuning
    let leadS: Double
    private let origin: LatLng
    private let doors: [String: P]
    private let blocks: [[P]]
    /// The blocks' convex corners pushed half a metre out (`bends`), the points a path may bend at.
    private let corners: [P]
    private var history: [String: [(t: TimeInterval, d: Double)]] = [:]
    private var fired: [String: TimeInterval] = [:]

    init(doors: [String: LatLng], blocks: [[LatLng]], leadS: Double, tuning: Tuning = Tuning()) {
        let all = Array(doors.values) + blocks.flatMap { $0 }
        let o = all.isEmpty ? LatLng(lat: 0, lng: 0)
            : LatLng(lat: all.map(\.lat).reduce(0, +) / Double(all.count), lng: all.map(\.lng).reduce(0, +) / Double(all.count))
        origin = o
        self.leadS = leadS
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

    /// The walking distance from a position to each door, or nil when the position is inside a block.
    func distances(_ at: LatLng) -> [String: Double]? {
        let p = Self.project(at, origin)
        if blocks.contains(where: { Self.inside(p, $0) }) { return nil }
        return doors.mapValues { walking(p, $0) }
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
    mutating func fix(_ at: LatLng, accuracy: Double, t: TimeInterval, walking: Bool) -> [Fire] {
        guard accuracy >= 0, accuracy <= tuning.maxAccuracy, let ds = distances(at) else { return [] }
        var out: [Fire] = []
        for (door, d) in ds.sorted(by: { $0.key < $1.key }) {
            var h = (history[door] ?? []) + [(t, d)]
            h.removeAll { $0.t < t - tuning.window }
            history[door] = h
            if let f = fired[door], d > tuning.rearmDistance || t - f > tuning.rearmAfter { fired[door] = nil }
            guard walking, fired[door] == nil, d <= tuning.maxDistance,
                  let v = Self.closing(h), v >= tuning.minSpeed, v <= tuning.maxSpeed else { continue }
            let eta = d / v
            guard eta <= leadS else { continue }
            fired[door] = t
            out.append(Fire(door: door, distance: d, speed: v, eta: eta))
        }
        return out
    }
}
