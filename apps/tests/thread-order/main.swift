// The watch thread's order rules (Watch/ThreadOrder.swift). Run: apps/tests/run-thread-order.sh
import Foundation

/// The fields of the watch's `Message` (Watch/Hub.swift) that the rules read.
struct Message {
    let id: String
    var role: String? = nil
    var text: String? = nil
    var request_id: String? = nil
    var created_at: String? = nil
}

var failures = 0
func check(_ ok: Bool, _ what: String) { if !ok { failures += 1; print("FAIL:", what) } else { print("ok:", what) } }

func at(_ s: String) -> String { "2026-11-29T20:41:\(s)+00:00" }
func take(_ rows: [Message], _ arriving: [Message]) -> [String] {
    var t = rows
    for r in arriving { t.insert(r, at: ThreadOrder.place(r, in: t)) }
    return t.map(\.id)
}
let before = Message(id: "old", role: "assistant", request_id: "r0", created_at: at("10.000000"))
let words = Message(id: "u", role: "user", request_id: "r1", created_at: at("47.756841"))
let reply = Message(id: "a", role: "assistant", request_id: "r1", created_at: at("47.758539"))

check(take([before], [words, reply]) == ["old", "u", "a"], "words then reply, in arrival order")
check(take([before], [reply, words]) == ["old", "u", "a"], "a reply that arrives first still goes under its words")
let later = Message(id: "n", role: "user", request_id: "r2", created_at: at("59.000000"))
check(take([before, later], [reply, words]) == ["old", "u", "a", "n"], "late rows go back to their own time")
let untimed = Message(id: "f", role: "assistant", request_id: "r3")
check(take([before], [untimed]) == ["old", "f"], "a row with no time goes at the end")
let untimedWords = Message(id: "fu", role: "user", request_id: "r3")
check(take([before, untimed], [untimedWords]) == ["old", "fu", "f"], "untimed words still go above their reply")

check(ThreadOrder.misordered([before, words, reply]).isEmpty, "an ordered thread is not reported")
let bad = ThreadOrder.misordered([before, reply, words])
check(bad.count == 1 && bad[0].id == "r1" && bad[0].replyAt == 1 && bad[0].wordsAt == 2, "a reply above its words is reported")
check(ThreadOrder.misordered([words, reply, words]).isEmpty, "a row drawn twice counts at its first place")
check(ThreadOrder.misordered([Message(id: "x", role: "assistant"), Message(id: "y", role: "user")]).isEmpty,
      "rows with no request are never paired")

// Held rows trimmed out of the thread keep their place: words still above their reply.
check(ThreadOrder.sorted([reply, before, later, words]).map(\.id) == ["old", "u", "a", "n"], "held rows sort by their own times and pairing")
let tieWords = Message(id: "tu", role: "user", request_id: "r4", created_at: at("30.000000"))
let tieReply = Message(id: "ta", role: "assistant", request_id: "r4", created_at: at("30.000000"))
check(ThreadOrder.sorted([tieReply, tieWords]).map(\.id) == ["tu", "ta"], "words and reply written at the same instant: words first")

if failures > 0 { print("\(failures) failed"); exit(1) }
