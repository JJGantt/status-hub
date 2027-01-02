// Where the handoff screen's picture and target are (Watch/HandoffAim.swift). Run: apps/tests/run-handoff-aim.sh
import CoreGraphics
import Foundation

var failures = 0
func check(_ ok: Bool, _ what: String) { if !ok { failures += 1; print("FAIL:", what) } else { print("ok:", what) } }
func near(_ a: CGFloat, _ b: CGFloat) -> Bool { abs(a - b) < 0.01 }

let watch = CGSize(width: 208, height: 248), mac = CGSize(width: 1400, height: 910)
func fresh(_ image: CGSize = mac) -> HandoffAim { var a = HandoffAim(); a.lay(image, in: watch); return a }

var a = fresh()
check(near(a.size.width, 208) && near(a.origin.x, 0) && near(a.origin.y, (248 - a.size.height) / 2), "the whole picture is fitted to the display's width and centred")
check(a.point == nil, "nothing is aimed at until he touches")

a.place(CGPoint(x: 104, y: 124), on: 3)
check(near(a.target!.x, 0.5) && near(a.target!.y, 0.5) && a.pressed(at: Date()) == 3, "a tap puts the target under the finger, on the picture showing")
check(!a.place(CGPoint(x: 100, y: 5), on: 3) && near(a.target!.y, 0.5), "a tap off the picture leaves the target alone")
a.move(CGSize(width: 20.8, height: 0), on: 3)
check(near(a.target!.x, 0.6) && near(a.point!.x, 124.8), "a drag moves it by the finger's own distance")
a.move(CGSize(width: 900, height: -900), on: 3)
check(a.target! == CGPoint(x: 1, y: 0), "it stops at the picture's corner")
check(a.point!.x <= 208 - HandoffAim.side + 0.01, "which is kept clear of the display's own edge")

a = fresh(); a.place(CGPoint(x: 60, y: 100), on: 1)
let before = a.point!, spot = a.target!
a.zoom(to: 4)
check(near(a.point!.x, before.x) && near(a.point!.y, before.y) && a.target! == spot, "zooming keeps the target on its spot and in its place")
a.move(CGSize(width: 40, height: 0), on: 1)
check(near(a.target!.x - spot.x, 40 / (208 * 4)), "zoomed in, the same drag is a finer move")
for _ in 0..<60 { a.move(CGSize(width: 30, height: 30), on: 1) }
check(a.target! == CGPoint(x: 1, y: 1), "zoomed in, dragging on reaches the far corner")
check(a.point!.x > 0 && a.point!.x < 208 && a.point!.y > 0 && a.point!.y <= 248 - HandoffAim.bottom + 0.01, "with the picture scrolled so the target is on screen, above the buttons")
a.zoom(to: 1)
check(near(a.size.width, 208) && a.target! == CGPoint(x: 1, y: 1), "zooming out keeps it on the same spot")

a = fresh(); a.zoom(to: 3)
check(a.origin.x <= 0 && a.origin.x + a.size.width >= 208 && a.origin.y <= 0 && a.origin.y + a.size.height >= 248, "a zoomed picture fills the display")
a = fresh(CGSize(width: 400, height: 600)); a.place(CGPoint(x: 100, y: 240), on: 1)
check(a.point!.y <= 248 - HandoffAim.bottom + 0.01, "a tall picture moves up so a target low on it is above the buttons")

// The click is made on what he was looking at.
let t0 = Date(timeIntervalSince1970: 1000)
a = fresh(); a.place(CGPoint(x: 104, y: 124), on: 5)
a.replaced(by: 6, at: t0)
check(a.target != nil && a.pressed(at: t0.addingTimeInterval(0.2)) == 5, "a picture that came up under the press is not the one he aimed on")
check(a.pressed(at: t0.addingTimeInterval(1)) == 6, "once he has had time to see it, it is")
a.replaced(by: 7, at: t0.addingTimeInterval(1)); a.move(CGSize(width: 1, height: 0), on: 7)
check(a.pressed(at: t0.addingTimeInterval(1.1)) == 7, "moving the target on a new picture aims on that one")
a.lay(mac, in: watch)
check(a.target != nil, "another picture of the same shape keeps the target")
a.zoom(to: 2); a.lay(CGSize(width: 600, height: 600), in: watch)
check(a.target == nil && a.zoom == 1, "a picture of another shape starts over")
exit(failures == 0 ? 0 : 1)
