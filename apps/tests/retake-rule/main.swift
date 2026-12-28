// Taking the microphone back after an interruption (Sources/RetakeRule.swift). Run: apps/tests/run-retake-rule.sh
import Foundation

var bad = 0
func check(_ ok: Bool, _ what: String) { print((ok ? "ok   " : "FAIL ") + what); if !ok { bad += 1 } }

var r = RetakeRule()
r.paused()
check(r.step(pausedFor: 1, active: true, calls: 0) == .take, "in front with no call: takes it back within a second or so")
check(r.step(pausedFor: 1, active: false, calls: 0) == .wait, "behind another app: waits")
check(r.step(pausedFor: 1, active: true, calls: 1) == .wait, "during a call: waits")
check(r.step(pausedFor: RetakeRule.within + 1, active: true, calls: 0) == .stop, "stops trying in the end")

r.refused("!pri")
check(r.step(pausedFor: 2, active: true, calls: 0) == .take, "a refusal is tried again")
check(r.tries == 1 && r.refusal == "!pri" && r.taken == 0, "a refusal is counted with its reason and is not a take")

r.took()
check(r.tries == 2 && r.taken == 1, "a take is counted")
r.paused()
check(r.tries == 0 && r.refusal == nil && r.taken == 1, "a new pause counts its own tries and keeps the recording's takes")
while r.taken < RetakeRule.most { r.took() }
check(r.step(pausedFor: 1, active: true, calls: 0) == .stop, "a microphone taken again each time is let go")

print(bad == 0 ? "all passed" : "\(bad) failed")
exit(bad == 0 ? 0 : 1)
