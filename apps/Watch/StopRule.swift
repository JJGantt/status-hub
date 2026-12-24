/// Where the stop button over the pages shows (`StopPlayback`). Pure, so `tests/stop-rule/main.swift` runs
/// it on the Mac.
enum StopRule {
    /// On every page while the watch plays anything, except where the page's own stop is already there: an
    /// open session's while a reply is spoken, the live mic page's while the room is played.
    static func shows(speaking: Bool, listening: Bool, sessionOpen: Bool, livePage: Bool) -> Bool {
        (speaking && !sessionOpen) || (listening && !livePage)
    }
}
