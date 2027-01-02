import CoreGraphics
import Foundation

/// **Where the handoff screen's picture and target are** (`HandoffView`). The target is a spot ON THE PICTURE
/// (fractions of it), so it stays on what it points at whatever the zoom. Pure, so `tests/handoff-aim/main.swift`
/// runs it on the Mac.
struct HandoffAim: Equatable {
    /// The display, and the picture at zoom 1: fitted whole inside it.
    private(set) var view = CGSize.zero
    private(set) var fit = CGSize.zero
    private(set) var zoom: CGFloat = 1
    /// The picture's top left corner on the display.
    private(set) var origin = CGPoint.zero
    private(set) var target: CGPoint?
    /// The screenshot the target was aimed on, sent with the click so the agent can check the screen against it.
    private(set) var seq = 0
    /// A picture that replaced it under the target, and when: the click is on that one once he has had time to see it.
    private var newer: (seq: Int, at: Date)?

    /// The corner curve, and the row of buttons: the target is never left under either.
    static let side: CGFloat = 14, top: CGFloat = 14, bottom: CGFloat = 54
    /// How long a picture is on screen before a press counts as made on it.
    static let seen: TimeInterval = 0.7

    static func == (a: HandoffAim, b: HandoffAim) -> Bool {
        a.view == b.view && a.fit == b.fit && a.zoom == b.zoom && a.origin == b.origin && a.target == b.target && a.seq == b.seq
    }

    var size: CGSize { CGSize(width: fit.width * zoom, height: fit.height * zoom) }
    /// The target on the display.
    var point: CGPoint? { target.map { CGPoint(x: origin.x + $0.x * size.width, y: origin.y + $0.y * size.height) } }

    /// A picture of this shape on a display of this size. The same shape keeps the zoom and the target; another
    /// shape (the whole screen for the part, a window resized) is a different picture, and both start over.
    mutating func lay(_ image: CGSize, in display: CGSize) {
        guard image.width > 0, image.height > 0, display.width > 0, display.height > 0 else { return }
        let s = min(display.width / image.width, display.height / image.height)
        let f = CGSize(width: image.width * s, height: image.height * s)
        let same = abs(f.width - fit.width) < 1 && abs(f.height - fit.height) < 1 && display == view
        guard !same else { return }
        view = display; fit = f; zoom = 1; target = nil; newer = nil
        settle()
    }

    /// A tap: the target goes where the finger is. Outside the picture there is nothing to click.
    @discardableResult mutating func place(_ p: CGPoint, on shot: Int) -> Bool {
        guard size.width > 0, size.height > 0 else { return false }
        let f = CGPoint(x: (p.x - origin.x) / size.width, y: (p.y - origin.y) / size.height)
        guard (0...1).contains(f.x), (0...1).contains(f.y) else { return false }
        target = f; seq = shot; newer = nil
        settle()
        return true
    }

    /// A drag moves the target by as much as the finger moved, wherever the finger is, so the finger never covers it.
    /// Zoomed in, the picture scrolls along to keep it away from the display's edges.
    mutating func move(_ d: CGSize, on shot: Int) {
        guard let t = target, size.width > 0, size.height > 0 else { return }
        target = CGPoint(x: min(max(t.x + d.width / size.width, 0), 1), y: min(max(t.y + d.height / size.height, 0), 1))
        seq = shot; newer = nil
        settle(follow: true)
    }

    /// Zooming keeps the target where it is on the display, or the middle of the display with no target.
    mutating func zoom(to z: CGFloat) {
        guard size.width > 0, size.height > 0 else { return }
        let p = point ?? CGPoint(x: view.width / 2, y: view.height / 2)
        let f = CGPoint(x: (p.x - origin.x) / size.width, y: (p.y - origin.y) / size.height)
        zoom = max(1, z)
        origin = CGPoint(x: p.x - f.x * size.width, y: p.y - f.y * size.height)
        settle()
    }

    mutating func clear() { target = nil; newer = nil; settle() }

    /// Another screenshot came up with the target still placed.
    mutating func replaced(by shot: Int, at now: Date) {
        if target != nil, shot != seq { newer = (shot, now) }
    }

    /// The screenshot a press now is made on. One that came up a moment ago is not it: he was aiming at the one before.
    func pressed(at now: Date) -> Int {
        if let n = newer, now.timeIntervalSince(n.at) >= Self.seen { return n.seq }
        return seq
    }

    private mutating func settle(follow: Bool = false) {
        origin.x = Self.edge(origin.x, size.width, view.width, target?.x, Self.side, Self.side, follow)
        origin.y = Self.edge(origin.y, size.height, view.height, target?.y, Self.top, Self.bottom, follow)
    }

    /// One axis: no black beside a picture that could fill it, centred when it is smaller, and then as far over as it
    /// takes to keep the target clear of the margins.
    private static func edge(_ o: CGFloat, _ length: CGFloat, _ room: CGFloat, _ t: CGFloat?,
                             _ near: CGFloat, _ far: CGFloat, _ follow: Bool) -> CGFloat {
        func keep(_ o: CGFloat, _ lo: CGFloat, _ hi: CGFloat) -> CGFloat {
            guard let t else { return o }
            let p = o + t * length
            return p < lo ? o + lo - p : p > hi ? o + hi - p : o
        }
        var at = o
        if length <= room { at = (room - length) / 2 } else {
            if follow { at = keep(at, room * 0.3, room * 0.7) }
            at = min(0, max(room - length, at))
        }
        return keep(at, near, room - far)
    }
}
