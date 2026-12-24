// When a hub read is tried again and what is reported (Sources/RetriedRead.swift). Run: apps/tests/run-retried-read.sh
import Foundation

var failures = 0
func check(_ ok: Bool, _ what: String) { if !ok { failures += 1; print("FAIL:", what) } else { print("ok:", what) } }

struct Case { var got: Int?; var tries = 0; var slept: [TimeInterval] = []; var reports: [RetriedRead.Report] = [] }
let timedOut = URLError(.timedOut)
let why = timedOut.localizedDescription

/// `failing` tries get no answer before one does; `neededFor` is how many times `needed` holds.
@MainActor func run(failing: Int, neededFor: Int = .max) async -> Case {
    var c = Case(), asked = 0
    c.got = await RetriedRead.run(needed: { asked += 1; return asked <= neededFor },
                                  sleep: { c.slept.append($0) }, report: { c.reports.append($0) }) {
        c.tries += 1
        if c.tries <= failing { throw timedOut }
        return 7
    }
    return c
}

var c = await run(failing: 0)
check(c.got == 7 && c.tries == 1 && c.reports.isEmpty, "an answer at once reports nothing")
c = await run(failing: 2)
check(c.got == 7 && c.slept == [30, 60], "a later try's answer is used")
check(c.reports == [.missed(why)], "a read that recovers is counted once, never an error")
c = await run(failing: 99)
check(c.got == nil && c.tries == 4 && c.slept == [30, 60, 120], "it stops after the last try")
check(c.reports == [.missed(why), .gaveUp(4, why)], "no answer on any try is an error")
c = await run(failing: 99, neededFor: 0)
check(c.tries == 1 && c.slept.isEmpty && c.reports == [.missed(why)], "a read nobody is waiting on is tried once and counted")
c = await run(failing: 99, neededFor: 1)
check(c.tries == 1 && c.slept == [30] && c.reports == [.missed(why)], "leaving home during the wait ends it")

let cancelled = Task { @MainActor () -> [RetriedRead.Report] in
    var r: [RetriedRead.Report] = []
    let _: Int? = await RetriedRead.run(needed: { true }, report: { r.append($0) }) {
        try await Task.sleep(for: .seconds(60)); return 1
    }
    return r
}
cancelled.cancel()
check(await cancelled.value.isEmpty, "a read replaced by a newer one reports nothing")

if failures > 0 { print("\(failures) failed"); exit(1) }
print("all passed")
