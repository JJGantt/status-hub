// Cases for AlarmClaim (the phone's audio for a ring) and AlarmMoment (when the watch rings).
import Foundation

var failed = 0
func check(_ ok: Bool, _ what: String) { if !ok { failed += 1; print("FAIL: \(what)") } }

struct Refused: Error {}
struct Other: Error {}
func claim(_ answers: [Error?]) -> (how: AlarmClaim.How?, asked: [Bool]) {
    var asked: [Bool] = []
    let how = try? AlarmClaim.claim(refused: { $0 is Refused }) { mixing in
        asked.append(mixing)
        if let e = answers[asked.count - 1] { throw e }
    }
    return (how, asked)
}
check(claim([nil]) == (.alone, [false]), "allowed: the ring has the audio to itself")
check(claim([Refused(), nil]) == (.mixed, [false, true]), "refused from the background: claimed mixed")
check(claim([Refused(), Refused()]) == (nil, [false, true]), "refused both ways: a failure")
check(claim([Other()]) == (nil, [false]), "refused for another reason: a failure, not tried mixed")

check(AlarmClaim.mixing(category: "AVAudioSessionCategorySoloAmbient", options: 0) == ("AVAudioSessionCategoryAmbient", 0), "solo ambient goes back as ambient")
check(AlarmClaim.mixing(category: "AVAudioSessionCategoryAmbient", options: 0) == ("AVAudioSessionCategoryAmbient", 0), "ambient already mixes")
check(AlarmClaim.mixing(category: "AVAudioSessionCategoryPlayAndRecord", options: 8) == ("AVAudioSessionCategoryPlayAndRecord", 9), "any other category keeps its options and mixes")

func parts(_ w: String?) -> [Int]? {
    AlarmMoment.read(w).map { let c = Calendar.current.dateComponents([.day, .hour, .minute, .second], from: $0); return [c.day!, c.hour!, c.minute!, c.second!] }
}
check(parts("2026-12-29T09:48:06")! == [29, 9, 48, 6], "a timer's moment keeps its seconds")
check(parts("2026-12-29T07:00")! == [29, 7, 0, 0], "a stamp to the minute")
check(parts("2026-12-29T09:48:06.000")! == [29, 9, 48, 6], "a fraction is dropped")
check(parts("2026-12-29") == nil && parts(nil) == nil, "no time, no moment")

// AlarmPlan: what the phone does to the alarms iOS holds.
let now = Date(timeIntervalSince1970: 1_800_000_000)
func uuid(_ n: UInt8) -> UUID { UUID(uuid: (n, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0)) }
func want(_ n: UInt8, _ s: Double) -> AlarmPlan.Want { .init(key: "k\(n)", id: uuid(n), at: now.addingTimeInterval(s)) }
func steps(_ w: [AlarmPlan.Want], _ h: [UUID: AlarmPlan.Held], kept: Set<UUID> = [], guided: Bool = false) -> AlarmPlan.Steps {
    AlarmPlan.steps(want: w, have: h, kept: kept, now: now, standDown: guided)
}
check(steps([want(2, 600), want(1, 60)], [:]) == .init(schedule: ["k1", "k2"]), "new alarms are scheduled, soonest first")
check(steps([want(1, 60)], [uuid(1): .waiting]) == .init(), "one already held is left alone")
check(steps([want(2, 600)], [uuid(1): .waiting]) == .init(cancel: [uuid(1)], schedule: ["k2"]), "a moved alarm: the old one goes, the new one comes")
check(steps([], [uuid(1): .ringing]) == .init(stop: [uuid(1)]), "answered somewhere else: the phone stops ringing")
check(steps([want(1, -30)], [uuid(1): .ringing]) == .init(), "past its moment and unanswered: it rings on")
check(steps([want(1, -30)], [:]) == .init(), "one whose moment has passed is not scheduled")
check(steps([], [uuid(1): .waiting], kept: [uuid(1)]) == .init(), "a snooze the hub never heard is kept")
check(steps([want(2, 60)], [uuid(1): .waiting], guided: true) == .init(cancel: [uuid(1)]), "in Guided Access the phone holds none")

print(failed == 0 ? "alarm rule: ok" : "alarm rule: \(failed) failed")
exit(failed == 0 ? 0 : 1)
