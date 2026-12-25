// The read marks the hub has not confirmed (Watch/OwedReads.swift). Run: apps/tests/run-owed-reads.sh
import Foundation
var failures = 0
func check(_ ok: Bool, _ what: String) { if !ok { failures += 1; print("FAIL:", what) } else { print("ok:", what) } }

var r = OwedReads()
check(r.take().isEmpty, "nothing owed at first")
check(!r.failed("a", backgrounded: true, inFront: false), "failed while still in the background: not sent now")
check(!r.failed("a", backgrounded: true, inFront: false), "the same mark failing twice")
check(!r.failed("b", backgrounded: false, inFront: true), "failed in front: waits for the next return, no loop")
check(r.take() == ["a", "b"], "every owed mark is sent on the return, once each")
check(r.take().isEmpty, "a mark taken is not sent twice")
check(r.failed("c", backgrounded: true, inFront: true), "surfaced as the app came back: sent now")
check(r.ids.isEmpty, "a mark sent now is not also owed")
check(!r.failed("c", backgrounded: false, inFront: true), "that second try failing in front is owed")
check(r.take() == ["c"], "and goes out on the next return")
if failures > 0 { print("\(failures) failed"); exit(1) }
