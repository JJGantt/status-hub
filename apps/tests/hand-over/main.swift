// When a finished recording's microphone stays open for the send (Watch/HandOver.swift). Run: apps/tests/run-hand-over.sh
import Foundation

var failures = 0
func check(_ ok: Bool, _ what: String) { if !ok { failures += 1; print("FAIL:", what) } else { print("ok:", what) } }

check(HandOver.keepsMicrophone(sending: true, live: true, background: true), "a command sent from the background keeps it")
check(!HandOver.keepsMicrophone(sending: true, live: true, background: false), "in front or dimmed it closes")
check(!HandOver.keepsMicrophone(sending: false, live: true, background: true), "a cancel, a cut or a follow-up closes it")
check(!HandOver.keepsMicrophone(sending: true, live: false, background: true), "a paused recording has none to keep")

if failures > 0 { print("\(failures) failed"); exit(1) }
print("all passed")
