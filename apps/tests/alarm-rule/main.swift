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

print(failed == 0 ? "alarm rule: ok" : "alarm rule: \(failed) failed")
exit(failed == 0 ? 0 : 1)
