import Foundation

/// The user's words to a session, with any pictures taken out of them. A session is typed into, so a picture
/// reaches it as a line naming local files (voice-pipeline orchestrator/src/handoff.js `withAttachments`); each
/// file's name is the picture's name on the hub. The same rule as `saidHtml` in the hub's cards/repos.js.
enum SaidPictures {
    static func split(_ text: String) -> (names: [String], words: String) {
        guard let m = text.prefixMatch(of: #/\[Jared attached [^:\]]*: ([^\]]+?) — read (?:it|them) now\.\]\s*/#)
        else { return ([], text) }
        let names = m.1.split(separator: ",").compactMap { part -> String? in
            let name = part.trimmingCharacters(in: .whitespaces).split(separator: "/").last.map(String.init) ?? ""
            return name.wholeMatch(of: #/[A-Za-z0-9_.\-]+/#) == nil ? nil : name
        }
        return (names, text[m.range.upperBound...].trimmingCharacters(in: .whitespacesAndNewlines))
    }

    /// Where the hub serves a sent picture.
    static func path(_ name: String) -> String {
        "/api/attachment?path=" + (name.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? name)
    }
}
