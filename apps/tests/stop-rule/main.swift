// Where the watch's stop button shows (Watch/StopRule.swift). Run: apps/tests/run-stop-rule.sh
import Foundation

var failures = 0
func check(_ ok: Bool, _ what: String) { if !ok { failures += 1; print("FAIL:", what) } else { print("ok:", what) } }
func shows(_ speaking: Bool, _ listening: Bool, open: Bool = false, live: Bool = false) -> Bool {
    StopRule.shows(speaking: speaking, listening: listening, sessionOpen: open, livePage: live)
}

check(!shows(false, false), "nothing playing, no button")
check(!shows(false, false, open: true), "nor in a session")
check(shows(true, false), "a reply being read shows it on any page")
check(shows(true, false, live: true), "the live mic page included")
check(!shows(true, false, open: true), "an open session has its own stop")
check(shows(false, true), "the room's microphone shows it on any page")
check(shows(false, true, open: true), "an open session included, whose own stop is only for replies")
check(!shows(false, true, live: true), "the live mic page has its own stop")

if failures > 0 { print("\(failures) failed"); exit(1) }
print("all passed")
