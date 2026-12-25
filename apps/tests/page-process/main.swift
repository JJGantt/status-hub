// The hub page's process ending under the app (Sources/PageProcessRule.swift). Run: apps/tests/run-page-process.sh
import Foundation

var bad = 0
func check(_ ok: Bool, _ what: String) { print((ok ? "ok   " : "FAIL ") + what); if !ok { bad += 1 } }
let t0 = Date(timeIntervalSince1970: 1_000_000)
func at(_ s: TimeInterval) -> Date { t0.addingTimeInterval(s) }

var r = PageProcessRule()
for i in 0..<10 { check(r.ended(now: at(Double(i)), active: false) == .whenActive, "behind another app it waits for him, death \(i + 1)") }
check(r.ended(now: at(11), active: true) == .reload, "in front it loads again at once, whatever happened behind")

r = PageProcessRule()
for i in 0..<PageProcessRule.most { check(r.ended(now: at(Double(i)), active: true) == .reload, "death \(i + 1) in front reloads") }
check(r.ended(now: at(5), active: true) == .giveUp, "one that keeps dying is not reloaded in a loop")
check(r.ended(now: at(5 + PageProcessRule.span * 2), active: true) == .reload, "a death long after counts afresh")

print(bad == 0 ? "all passed" : "\(bad) failed")
exit(bad == 0 ? 0 : 1)
