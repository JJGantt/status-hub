import Foundation

var failures = 0
func check(_ text: String, _ names: [String], _ words: String, _ what: String) {
    let got = SaidPictures.split(text)
    let ok = got.names == names && got.words == words
    print(ok ? "ok   " : "FAIL ", what, ok ? "" : "\(got)")
    if !ok { failures += 1 }
}

let dir = "/Users/x/.claude-desk-prompts"
check("just words", [], "just words", "words alone are left as they are")
check("[Jared attached a picture: \(dir)/a-1.jpg — read it now.] why is this red", ["a-1.jpg"], "why is this red", "one picture and words")
check("[Jared attached a picture: \(dir)/a-1.jpg — read it now.]", ["a-1.jpg"], "", "a picture alone")
check("[Jared attached 2 pictures: \(dir)/a.jpg, \(dir)/b.png — read them now.] both\nlines", ["a.jpg", "b.png"], "both\nlines", "several pictures")
check("see [Jared attached a picture: \(dir)/a.jpg — read it now.]", [], "see [Jared attached a picture: \(dir)/a.jpg — read it now.]", "only at the start")
check("[Jared attached a picture: \(dir)/a b?.jpg — read it now.] hi", [], "hi", "an unusable name is not asked for")
let p = SaidPictures.path("a-1.jpg")
let back = URLComponents(string: "https://h" + p)?.queryItems?.first?.value
print(back == "a-1.jpg" ? "ok   " : "FAIL ", "the path names the picture")
if back != "a-1.jpg" { failures += 1 }
exit(failures == 0 ? 0 : 1)
