// The log line for a failed handoff request (Watch/HandoffMiss.swift). Run: apps/tests/run-handoff-miss.sh
import Foundation

var failures = 0
func check(_ ok: Bool, _ what: String) { if !ok { failures += 1; print("FAIL:", what) } else { print("ok:", what) } }

let tls = URLError(.secureConnectionFailed)
let away = HandoffMiss.line("tap not sent", tls, away: true, waited: 1.5)
check(away["also"] as? String == "request-failed", "a tap cut off as the app went away is not raised beside the counted request")
check(away["background"] as? Bool == true, "it says the app was away")
let front = HandoffMiss.line("tap not sent", tls, away: false, waited: 1.5)
check(front["also"] == nil && front["level"] == nil, "a tap that fails in front is an error")
for l in [away, front] {
    check((l["msg"] as? String)?.hasPrefix("handoff tap not sent: ") == true, "the line says what was not sent")
    check((l["error"] as? URLError)?.code == .secureConnectionFailed, "the error itself goes with the line")
    check(l["waited_ms"] as? Int == 1500, "it says how long the request was out")
}
exit(failures == 0 ? 0 : 1)
