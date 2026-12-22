// A launch into recording (Sources/RecordLaunchRule.swift). Run: apps/tests/run-record-launch.sh
import Foundation

var failures = 0
func check(_ ok: Bool, _ what: String) { if !ok { failures += 1; print("FAIL:", what) } else { print("ok:", what) } }
let t0 = Date()
func at(_ s: TimeInterval) -> Date { t0.addingTimeInterval(s) }
func failed(_ s: RecordLaunchRule.Step) -> Bool { if case .failed = s { return true }; return false }
func left(_ s: RecordLaunchRule.Step) -> Bool { if case .left = s { return true }; return false }

var r = RecordLaunchRule(now: t0, starts: 3)
check(r.step(now: at(0), active: true, recording: false, starts: 3) == .ask, "in front, the page is asked at once")
r.answered(taken: true, now: at(0))
check(r.step(now: at(0.5), active: true, recording: false, starts: 3) == .wait, "once taken it is not asked twice")
check(r.step(now: at(1), active: true, recording: true, starts: 4) == .started, "a recording ends it")
check(r.step(now: at(3), active: true, recording: false, starts: 4) == .started, "one started and already stopped counts")

r = RecordLaunchRule(now: t0, starts: 0)
check(r.step(now: at(0), active: false, recording: false, starts: 0) == .wait, "not asked before the app is in front")
check(r.step(now: at(8), active: true, recording: false, starts: 0) == .ask, "asked when it comes to the front after unlocking")
check(r.step(now: at(27), active: true, recording: false, starts: 0) == .ask, "a slow page is asked until it is ready, timed from the front")
check(failed(r.step(now: at(29), active: true, recording: false, starts: 0)), "a page that never becomes ready fails")

r = RecordLaunchRule(now: t0, starts: 0)
_ = r.step(now: at(0), active: true, recording: false, starts: 0)
r.answered(taken: false, now: at(0))
check(r.step(now: at(0.25), active: true, recording: false, starts: 0) == .ask, "a page not ready or reloading is asked again")
r.answered(taken: true, now: at(0.25))
check(r.step(now: at(0.25 + RecordLaunchRule.activateWithin + 1), active: true, recording: false, starts: 0) == .wait, "still waiting while iOS refuses the microphone")
check(failed(r.step(now: at(10.5), active: true, recording: false, starts: 0)), "asked with no recording fails")
check(RecordLaunchRule.activateWithin > 4.7, "the retry outlasts the refusals seen")

r = RecordLaunchRule(now: t0, starts: 0)
_ = r.step(now: at(0), active: true, recording: false, starts: 0)
r.answered(taken: true, now: at(0))
r.pageLoaded()
check(r.step(now: at(1), active: true, recording: false, starts: 0) == .ask, "a page that reloaded after taking it is asked again")

r = RecordLaunchRule(now: t0, starts: 0)
_ = r.step(now: at(0), active: true, recording: false, starts: 0)
check(left(r.step(now: at(1), active: false, recording: false, starts: 0)), "leaving the app ends it, so it cannot open the microphone later")
r = RecordLaunchRule(now: t0, starts: 0)
check(left(r.step(now: at(31), active: false, recording: false, starts: 0)), "never unlocked ends it")
r = RecordLaunchRule(now: t0, starts: 2)
check(r.step(now: at(0), active: true, recording: true, starts: 2) == .started, "a recording already running is left alone")

if failures > 0 { print("\(failures) failed"); exit(1) }
print("all passed")
