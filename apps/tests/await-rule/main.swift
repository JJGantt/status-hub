// When the watch lets go of a follow-up it is waiting on (Watch/AwaitRule.swift). Run: apps/tests/run-await-rule.sh
import Foundation

var failures = 0
func check(_ ok: Bool, _ what: String) { if !ok { failures += 1; print("FAIL:", what) } else { print("ok:", what) } }

let now = Date()
let old = ["m": now.addingTimeInterval(-300)]
let fresh = ["m": now.addingTimeInterval(-5)]
func gone(_ seqs: [Int], _ cmds: Set<String>, _ sent: [String: Date]) -> Set<String> {
    AwaitRule.gone(waiting: ["m"], seqs: seqs, cmds: cmds, sentAt: sent, now: now, after: 120)
}

check(gone(Array(100...129), [], old) == ["m"], "an old follow-up missing from a whole list is let go")
check(gone(Array(100...129), ["m"], old).isEmpty, "one the list holds is still waited on")
check(gone(Array(100...129), [], fresh).isEmpty, "a fresh one is given time to show up")
check(gone(Array(100...107) + [129], [], old).isEmpty, "a frame past a gap does not decide it: the gap may hold its prompt")
check(gone(Array(100...107) + [129], [], [:]).isEmpty, "not even for one with no send time")
check(gone([], [], old) == ["m"], "an empty list has no gap")
check(gone([42], [], old) == ["m"], "one event has no gap")

if failures > 0 { print("\(failures) failed"); exit(1) }
print("all passed")
